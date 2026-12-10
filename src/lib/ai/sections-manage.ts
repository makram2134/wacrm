import type { SupabaseClient } from '@supabase/supabase-js';
import type { Conversation, ConversationStatus } from '@/types';
import { isWithin24hWindow } from '@/lib/payments/receipts';
import { dispatchInboundToAiReply } from './auto-reply';
import { isSupportContact } from './ai-list-status';
import { normalizeConversation } from '@/lib/inbox/conversations';
import {
  applyInboxSection,
  INBOX_SECTIONS,
  type InboxSection,
} from '@/lib/inbox/inbox-sections';
import { deriveChatLabel, type ChatLabel } from '@/lib/inbox/chat-labels';

/**
 * Managed by AI — section batch processing (2026-12-10, user order).
 *
 * One section's "Managed by AI" control (or the master control for
 * ALL sections) hands that section's chats to the AI. Every reply
 * goes through the EXISTING dispatcher (`dispatchInboundToAiReply`
 * in ./auto-reply) — this module never sends a message itself, so
 * the 24h conversation memory (loadConversationMemory), the price
 * grounding, the handoff rules and the text-only policy all apply
 * exactly as they do to a live inbound. There is deliberately no
 * second dispatcher and no direct Meta send in this file.
 *
 * Per section, the AI does:
 *   unread     — replies to the chats with unread customer messages.
 *   today / last24h — replies to the chats in that window that are
 *     still waiting on us (same unanswered-inbound rule as unread).
 *   completed  — nothing to reply to by definition (deal done);
 *     chats here are normally skipped as already-answered, and the
 *     summary says so. A completed chat with a NEW unanswered
 *     inbound still gets a reply.
 *   processing — re-asks / follows up the ones waiting for a reply:
 *     chats with an unanswered inbound get a reply; chats where WE
 *     are waiting for the customer have no unanswered inbound, so
 *     there is nothing to answer — they are skipped as
 *     already-answered (a follow-up nudge to a silent customer is
 *     the follow-ups system's job, not a re-answer of old text).
 *   no-reply   — replies to chats where the customer wrote and we
 *     never replied at all.
 *   all        — the union of every section, each chat once.
 *
 * Safety, per chat, in order (first match wins):
 *   ai_off            — the per-chat AI toggle is OFF. Skipped and
 *                       reported, NEVER overridden.
 *   assigned_to_human — a human owns the thread (unless the chat is
 *                       pinned AI-ON or a Support chat, where the
 *                       dispatcher itself lifts the gate).
 *   no_inbound        — the customer never wrote anything.
 *   already_answered  — our reply is already the latest message
 *                       (covers "already answered" and "we are the
 *                       ones waiting for the customer").
 *   window_closed     — the last inbound is older than 24h: no
 *                       free-form text may go out (template rules),
 *                       so the chat is skipped, not templated.
 *   dispatch_no_reply — the dispatcher ran but no reply went out
 *                       (its own gates: message-automation
 *                       stand-down, rate limit, handoff, or a
 *                       no-text model answer).
 *   dispatch_error    — the dispatcher threw (it owns its try/catch
 *                       and should not, but a throw must not kill
 *                       the rest of the batch).
 * A reply is only reported as `replied` when it is VERIFIED after
 * the dispatch: the reply counter advanced, or last_reply_at moved
 * past its pre-dispatch value. A customer reply that lands while
 * the batch runs is caught by the fresh re-read right before each
 * chat's dispatch ("stop on a customer reply").
 */

/** Max chats processed in one manage call (bounds LLM latency). */
export const SECTION_MANAGE_DEFAULT_LIMIT = 10;
/** Max chats the lister may return (candidates before section filter). */
export const SECTION_MANAGE_LIST_LIMIT = 200;

export type SectionManageTarget = InboxSection | 'all';

export function isSectionManageTarget(
  value: unknown
): value is SectionManageTarget {
  return (
    value === 'all' ||
    (typeof value === 'string' &&
      (INBOX_SECTIONS as readonly string[]).includes(value))
  );
}

export type SectionManageSkipReason =
  | 'ai_off'
  | 'assigned_to_human'
  | 'no_inbound'
  | 'already_answered'
  | 'window_closed'
  | 'dispatch_no_reply'
  | 'dispatch_error'
  | 'not_found';

export interface SectionManageChatResult {
  conversationId: string;
  contactName: string | null;
  outcome: 'replied' | 'skipped';
  /** Present only when outcome is "skipped". */
  reason?: SectionManageSkipReason;
  /** Human-readable detail for the reason (never a secret). */
  detail?: string;
}

export interface SectionManageSummary {
  section: SectionManageTarget;
  /** Chats in the section (before the per-call limit). */
  total: number;
  processed: number;
  replied: number;
  skipped: number;
  /** True when `total` exceeded the per-call limit. */
  truncated: boolean;
  results: SectionManageChatResult[];
}

/**
 * One candidate chat, as the route's store adapter loads it.
 * `orders` / `deals` drive the label + completed/processing
 * sections; `latestInboundWamid` is Meta's message id of the
 * customer's latest inbound (the dispatcher shows typing + marks
 * it read while it replies).
 */
export interface SectionManageChat {
  id: string;
  contactId: string;
  contactName: string | null;
  status: ConversationStatus;
  assignedAgentId: string | null;
  aiDisabled: boolean;
  aiOverride: boolean;
  /** Contact carries the "Support" tag (dispatcher lifts the assignment gate). */
  supportMode: boolean;
  unreadCount: number;
  lastMessageAt: string | null | undefined;
  lastInboundAt: string | null | undefined;
  lastReplyAt: string | null | undefined;
  createdAt: string;
  contactCreatedAt: string | null | undefined;
  replyCount: number;
  orders: { status: string; needs_review?: boolean | null }[];
  deals: { status?: string | null }[];
  latestInboundWamid: string | null;
}

/** Fresh per-chat state, re-read right before (and after) dispatch. */
export interface SectionManageFreshState {
  aiDisabled: boolean;
  assignedAgentId: string | null;
  aiOverride: boolean;
  lastInboundAt: string | null | undefined;
  lastReplyAt: string | null | undefined;
  replyCount: number;
}

export interface SectionManageDeps {
  /** Account-scoped candidates, newest first (route implements over Supabase). */
  listChats: () => Promise<SectionManageChat[]>;
  /** Fresh single-chat read (null when the chat is gone). */
  refreshChat: (
    conversationId: string
  ) => Promise<SectionManageFreshState | null>;
  /** The dispatcher — defaults to the real one; injectable for tests. */
  dispatch?: typeof dispatchInboundToAiReply;
}

function toConversation(chat: SectionManageChat): Conversation {
  return {
    id: chat.id,
    user_id: '',
    contact_id: chat.contactId,
    status: chat.status,
    assigned_agent_id: chat.assignedAgentId ?? undefined,
    unread_count: chat.unreadCount,
    last_message_at: chat.lastMessageAt ?? undefined,
    last_inbound_at: chat.lastInboundAt,
    last_reply_at: chat.lastReplyAt,
    created_at: chat.createdAt,
    updated_at: chat.createdAt,
    ai_autoreply_disabled: chat.aiDisabled,
    ai_autoreply_override: chat.aiOverride,
    ai_reply_count: chat.replyCount,
    contact: {
      id: chat.contactId,
      name: chat.contactName ?? '',
      phone: '',
      created_at: chat.contactCreatedAt ?? chat.createdAt,
      updated_at: chat.contactCreatedAt ?? chat.createdAt,
    } as Conversation['contact'],
  };
}

function chatLabel(chat: SectionManageChat, now: number): ChatLabel | null {
  return deriveChatLabel({
    conversation: {
      status: chat.status,
      created_at: chat.createdAt,
      last_inbound_at: chat.lastInboundAt,
      last_reply_at: chat.lastReplyAt,
      contact: chat.contactCreatedAt
        ? { created_at: chat.contactCreatedAt }
        : null,
    },
    orders: chat.orders,
    deals: chat.deals,
    now,
  });
}

async function manageOneChat(
  chat: SectionManageChat,
  args: { accountId: string; configOwnerUserId: string; now: number },
  deps: SectionManageDeps
): Promise<SectionManageChatResult> {
  const base = { conversationId: chat.id, contactName: chat.contactName };
  const skip = (
    reason: SectionManageSkipReason,
    detail: string
  ): SectionManageChatResult => ({
    ...base,
    outcome: 'skipped',
    reason,
    detail,
  });

  // Fresh re-read: a customer reply that landed while the batch
  // runs must stop this chat (never answer a stale snapshot).
  const fresh = await deps.refreshChat(chat.id);
  if (!fresh) return skip('not_found', 'Chat no longer exists.');

  if (fresh.aiDisabled)
    return skip('ai_off', 'AI is turned off for this chat (per-chat toggle).');
  const gateLifted = fresh.aiOverride || chat.supportMode;
  if (fresh.assignedAgentId && !gateLifted)
    return skip('assigned_to_human', 'A human agent owns this thread.');
  if (!fresh.lastInboundAt)
    return skip('no_inbound', 'The customer never wrote anything.');
  if (fresh.lastReplyAt && fresh.lastReplyAt >= fresh.lastInboundAt)
    return skip(
      'already_answered',
      'Our reply is already the latest message — nothing unanswered to reply to.'
    );
  if (!isWithin24hWindow(new Date(fresh.lastInboundAt), new Date(args.now)))
    return skip(
      'window_closed',
      'Last customer message is older than 24h — no free-form text may go out.'
    );
  if (!chat.latestInboundWamid)
    return skip('no_inbound', 'No customer message id to reply to.');

  const dispatch = deps.dispatch ?? dispatchInboundToAiReply;
  try {
    await dispatch({
      accountId: args.accountId,
      conversationId: chat.id,
      contactId: chat.contactId,
      configOwnerUserId: args.configOwnerUserId,
      inboundMessageId: chat.latestInboundWamid,
    });
  } catch (err) {
    return skip(
      'dispatch_error',
      err instanceof Error ? err.message : 'Dispatcher failed.'
    );
  }

  // Verify the reply actually went out — the dispatcher returns
  // void and silently no-ops behind its own gates, so "called it"
  // is not "replied". The bump (migration 063) advances the
  // counter only when a send proceeds; last_reply_at is trigger-
  // maintained on every outbound message, so it covers the
  // pre-migration case too.
  const after = await deps.refreshChat(chat.id);
  const replied =
    !!after &&
    (after.replyCount > fresh.replyCount ||
      (!!after.lastReplyAt && after.lastReplyAt > (fresh.lastReplyAt ?? '')));
  if (!replied)
    return skip(
      'dispatch_no_reply',
      'The AI dispatcher ran but sent no reply (its own gate — automation stand-down, rate limit, or handoff — held).'
    );
  return { ...base, outcome: 'replied' };
}

export async function manageInboxSection(
  args: {
    accountId: string;
    configOwnerUserId: string;
    section: SectionManageTarget;
    limit?: number;
    now?: number;
  },
  deps: SectionManageDeps
): Promise<SectionManageSummary> {
  const now = args.now ?? Date.now();
  const limit = args.limit ?? SECTION_MANAGE_DEFAULT_LIMIT;
  const chats = await deps.listChats();
  const labelById = new Map<string, ChatLabel | null>(
    chats.map((c) => [c.id, chatLabel(c, now)])
  );
  const conversations = chats.map(toConversation);

  // Section membership, computed from the same live data the list
  // shows. "all" is the union of every section, each chat once,
  // in section order (unread first — the most urgent).
  let targets: Conversation[];
  if (args.section === 'all') {
    const seen = new Set<string>();
    targets = [];
    for (const section of INBOX_SECTIONS) {
      for (const c of applyInboxSection(
        conversations,
        section,
        now,
        labelById
      )) {
        if (!seen.has(c.id)) {
          seen.add(c.id);
          targets.push(c);
        }
      }
    }
  } else {
    targets = applyInboxSection(conversations, args.section, now, labelById);
  }

  const chatById = new Map(chats.map((c) => [c.id, c]));
  const selected = targets.slice(0, limit);
  const results: SectionManageChatResult[] = [];
  for (const conv of selected) {
    const chat = chatById.get(conv.id);
    if (!chat) continue;
    results.push(await manageOneChat(chat, { ...args, now }, deps));
  }
  const replied = results.filter((r) => r.outcome === 'replied').length;
  return {
    section: args.section,
    total: targets.length,
    processed: results.length,
    replied,
    skipped: results.length - replied,
    truncated: targets.length > selected.length,
    results,
  };
}

// ------------------------------------------------------------
// Supabase store adapter (route layer)
// ------------------------------------------------------------

const CANDIDATE_COLUMNS =
  'id, contact_id, status, assigned_agent_id, ai_autoreply_disabled, ' +
  'ai_autoreply_override, ai_reply_count, unread_count, last_message_at, ' +
  'last_inbound_at, last_reply_at, created_at, ' +
  'contact:contacts(*, contact_tags(tags(*)))';

const FRESH_COLUMNS =
  'ai_autoreply_disabled, assigned_agent_id, ai_autoreply_override, ' +
  'last_inbound_at, last_reply_at, ai_reply_count';

/**
 * The `SectionManageDeps` over a Supabase client (the RLS-scoped
 * client from `requireRole` in the route — tenancy is enforced by
 * RLS, so no account filter is added to the conversations query;
 * the orders query keeps its explicit `account_id` filter, as the
 * contacts-history route does). Every lookup is fail-open to an
 * empty list except the candidate list itself: a failed candidate
 * list means "nothing to manage" rather than a 500 mid-batch.
 */
export function createSupabaseSectionManageDeps(
  db: SupabaseClient,
  accountId: string
): SectionManageDeps {
  return {
    async listChats(): Promise<SectionManageChat[]> {
      const { data, error } = await db
        .from('conversations')
        .select(CANDIDATE_COLUMNS)
        .order('last_message_at', { ascending: false })
        .limit(SECTION_MANAGE_LIST_LIMIT);
      if (error || !data) {
        console.error('[sections manage] conversations list failed:', error);
        return [];
      }
      const rows = (
        data as unknown as Parameters<typeof normalizeConversation>[0][]
      ).map((r) => normalizeConversation(r));
      const ids = rows.map((c) => c.id);
      if (ids.length === 0) return [];

      // Orders / deals / latest customer messages, one query each.
      // Orders and deals fail open to [] (a missing table must not
      // block the unread / no-reply sections, which need no labels);
      // the messages query is capped at 1000 rows — a chat whose
      // latest inbound falls outside that window is skipped as
      // no_inbound (safe, never a wrong send).
      const [ordersRes, dealsRes, msgsRes] = await Promise.all([
        db
          .from('orders')
          .select('conversation_id, status, needs_review')
          .eq('account_id', accountId)
          .in('conversation_id', ids),
        db
          .from('deals')
          .select('conversation_id, status')
          .in('conversation_id', ids),
        db
          .from('messages')
          .select('conversation_id, message_id, created_at')
          .in('conversation_id', ids)
          .eq('sender_type', 'customer')
          .order('created_at', { ascending: false })
          .limit(1000),
      ]);
      if (ordersRes.error)
        console.warn(
          '[sections manage] orders lookup failed:',
          ordersRes.error
        );
      if (dealsRes.error)
        console.warn('[sections manage] deals lookup failed:', dealsRes.error);
      if (msgsRes.error)
        console.warn(
          '[sections manage] messages lookup failed:',
          msgsRes.error
        );

      const ordersByConv = new Map<
        string,
        { status: string; needs_review?: boolean | null }[]
      >();
      for (const o of (ordersRes.data ?? []) as {
        conversation_id: string;
        status: string;
        needs_review?: boolean | null;
      }[]) {
        const list = ordersByConv.get(o.conversation_id) ?? [];
        list.push({ status: o.status, needs_review: o.needs_review });
        ordersByConv.set(o.conversation_id, list);
      }
      const dealsByConv = new Map<string, { status?: string | null }[]>();
      for (const d of (dealsRes.data ?? []) as {
        conversation_id: string;
        status?: string | null;
      }[]) {
        const list = dealsByConv.get(d.conversation_id) ?? [];
        list.push({ status: d.status });
        dealsByConv.set(d.conversation_id, list);
      }
      // Rows arrive newest-first, so the first row per conversation
      // is its latest customer message.
      const latestByConv = new Map<
        string,
        { message_id: string | null; created_at: string }
      >();
      for (const m of (msgsRes.data ?? []) as {
        conversation_id: string;
        message_id: string | null;
        created_at: string;
      }[]) {
        if (!latestByConv.has(m.conversation_id)) {
          latestByConv.set(m.conversation_id, {
            message_id: m.message_id,
            created_at: m.created_at,
          });
        }
      }

      return rows.map((c) => ({
        id: c.id,
        contactId: c.contact_id,
        contactName: c.contact?.name ?? c.contact?.phone ?? null,
        status: c.status,
        assignedAgentId: c.assigned_agent_id ?? null,
        aiDisabled: c.ai_autoreply_disabled ?? false,
        aiOverride: c.ai_autoreply_override ?? false,
        supportMode: isSupportContact(c.contact?.tags),
        unreadCount: c.unread_count ?? 0,
        lastMessageAt: c.last_message_at,
        lastInboundAt: c.last_inbound_at,
        lastReplyAt: c.last_reply_at,
        createdAt: c.created_at,
        contactCreatedAt: c.contact?.created_at ?? null,
        replyCount: c.ai_reply_count ?? 0,
        orders: ordersByConv.get(c.id) ?? [],
        deals: dealsByConv.get(c.id) ?? [],
        latestInboundWamid: latestByConv.get(c.id)?.message_id ?? null,
      }));
    },

    async refreshChat(
      conversationId: string
    ): Promise<SectionManageFreshState | null> {
      const { data, error } = await db
        .from('conversations')
        .select(FRESH_COLUMNS)
        .eq('id', conversationId)
        .maybeSingle();
      if (error || !data) return null;
      const row = data as unknown as {
        ai_autoreply_disabled?: boolean | null;
        assigned_agent_id?: string | null;
        ai_autoreply_override?: boolean | null;
        last_inbound_at?: string | null;
        last_reply_at?: string | null;
        ai_reply_count?: number | null;
      };
      return {
        aiDisabled: row.ai_autoreply_disabled ?? false,
        assignedAgentId: row.assigned_agent_id ?? null,
        aiOverride: row.ai_autoreply_override ?? false,
        lastInboundAt: row.last_inbound_at,
        lastReplyAt: row.last_reply_at,
        replyCount: row.ai_reply_count ?? 0,
      };
    },
  };
}
