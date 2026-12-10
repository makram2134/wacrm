import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { dispatchInboundToAiReply } from './auto-reply'
import {
  sendKeywordFallbackIfNoReply,
  type SendKeywordFallbackInput,
} from './keyword-fallback'

/** The keyword fallback's function type, for injection in tests. */
export type KeywordFallbackFn = typeof sendKeywordFallbackIfNoReply
export type KeywordFallbackArgs = SendKeywordFallbackInput

/**
 * Dispatch watchdog (safety net for the AI-no-reply failure, 2026-12-10).
 *
 * Failure it covers: a customer message lands, the row is saved, but the
 * AI dispatch never reaches the model call — 0 `auto_reply` rows in
 * `ai_usage_log` after the message while AI-draft rows prove the model
 * works (Bilal Khan 2026-12-09 18:25, It's Khan 6b80a327 2026-12-09
 * 16:08, Dill Sa Dill Tak 797826a1 2026-12-10 09:14). All gates pass;
 * the webhook's `after()` processing dies or is diverted before the
 * dispatch, and nothing retries it.
 *
 * The watchdog runs inside the existing follow-ups cron tick
 * (`GET /api/follow-ups/run-due`, every 5 min) and re-dispatches a
 * stuck message to the AI via `dispatchInboundToAiReply` — the same
 * dispatcher the webhook uses, so its AI-OFF / assigned / blocked
 * gates still apply. If the re-dispatch still yields no reply, the
 * keyword fallback is the last resort.
 *
 * Bounds (all mandatory):
 *   - recent window only (last 2 h) + a 5 min minimum age, so a
 *     dispatch that is merely slow is never raced by the watchdog;
 *   - latest unanswered customer message per conversation only, so
 *     a burst never multi-dispatches;
 *   - max 2 watchdog attempts per message, counted in `audit_log`
 *     (`action = 'ai_dispatch_watchdog'`); a third attempt is refused;
 *   - never re-dispatch a message the owner already answered, one
 *     the AI already replied to, one with an `auto_reply` usage row
 *     after it, or one carrying a dispatch-attempt marker
 *     (`action = 'ai_dispatch_attempt'` — written by the webhook's
 *     marker step; a marked message was attempted, so its silence is
 *     a different failure and not the watchdog's to retry);
 *   - the reply re-check runs IMMEDIATELY before dispatching, so a
 *     reply that landed between the scan and the dispatch can never
 *     double-send.
 *
 * The watchdog never throws: any per-candidate or per-query failure
 * is logged and skipped, and the tick that hosts it wraps the call
 * in its own try/catch as well.
 */

/** One row of `conversations` as the watchdog needs it. `user_id` is
 *  the config owner — the webhook stamps it as the sender-of-record
 *  on conversation creation, so it is the `configOwnerUserId` the
 *  dispatcher expects. */
export interface WatchdogConversation {
  id: string
  account_id: string
  contact_id: string
  user_id: string
  ai_autoreply_disabled: boolean
  ai_autoreply_override: boolean
}

/** One customer message that may be stuck. */
export interface WatchdogInboundMessage {
  id: string
  conversation_id: string
  content_text: string | null
  content_type: string
  /** Meta wamid, for the dispatcher's typing indicator. */
  message_id: string | null
  created_at: string
}

/**
 * DB port for the watchdog (mirrors the FollowUpsDb pattern in
 * `src/lib/follow-ups/runner.ts`): the core logic runs against this
 * narrow interface so tests can use an in-memory fake, and
 * `createSupabaseDispatchWatchdogDb` adapts a real Supabase client.
 * Every method is fail-soft — a query error returns the empty /
 * false answer and logs, never throws.
 */
export interface DispatchWatchdogDb {
  /** Customer messages in the window, newest first. */
  listRecentCustomerMessages(
    sinceIso: string,
    limit: number,
  ): Promise<WatchdogInboundMessage[]>
  getConversation(
    conversationId: string,
  ): Promise<WatchdogConversation | null>
  /** Any bot or owner message created after `afterIso`? */
  hasReplyAfter(conversationId: string, afterIso: string): Promise<boolean>
  /** Any `auto_reply` usage row created after `afterIso`? */
  hasAutoReplyUsageAfter(
    conversationId: string,
    afterIso: string,
  ): Promise<boolean>
  /**
   * Dispatch-attempt marker? Exact convention (migration 080
   * `audit_log`): action='ai_dispatch_attempt',
   * entity_type='inbound_message', entity_id=<messages.id>.
   */
  hasDispatchAttempt(messageId: string): Promise<boolean>
  /** How many watchdog attempts this message already has. */
  countWatchdogAttempts(messageId: string): Promise<number>
  /**
   * Record one watchdog attempt (`action='ai_dispatch_watchdog'`,
   * same entity convention, details carry `meta_message_id` and
   * `conversation_id`). Returns false when the insert failed — the
   * caller must then skip the dispatch, because the attempt bound
   * cannot be enforced.
   */
  recordWatchdogAttempt(input: {
    accountId: string
    messageId: string
    conversationId: string
    metaMessageId: string | null
  }): Promise<boolean>
}

export interface DispatchWatchdogDeps {
  /** Defaults to the real dispatcher. Tests inject a fake. */
  dispatch?: typeof dispatchInboundToAiReply
  /** Defaults to the real keyword fallback. Tests inject a fake. */
  sendKeywordFallback?: KeywordFallbackFn
  /**
   * Raw Supabase client handed to the keyword fallback (it sends
   * through the real client, not the watchdog's DB port). Defaults
   * to the admin client; the route passes the same client the port
   * was built from.
   */
  fallbackDb?: SupabaseClient
  now?: () => Date
  /** Look-back window in minutes. Default 120 (last 2 h only). */
  windowMinutes?: number
  /** Minimum message age in minutes. Default 5 (one cron tick):
   *  a dispatch that is merely slow is never raced. */
  minAgeMinutes?: number
  /** Max watchdog attempts per message. Default 2. */
  maxAttemptsPerMessage?: number
  /** Cap on customer messages scanned per tick. Default 100. */
  maxMessagesPerTick?: number
  /** Cap on conversations re-dispatched per tick. Default 20. */
  maxConversationsPerTick?: number
}

export interface DispatchWatchdogSummary {
  /** Stuck-candidate messages examined (latest per conversation). */
  checked: number
  /** Watchdog re-dispatches attempted. */
  redispatched: number
  /** Keyword fallbacks actually sent (`sent` / `sent_generic`). */
  fallbackSent: number
  /** Candidates skipped (answered, marked, attempts exhausted,
   *  AI-off, unrecordable, …). */
  skipped: number
}

const WATCHDOG_ACTION = 'ai_dispatch_watchdog'
const DISPATCH_ATTEMPT_ACTION = 'ai_dispatch_attempt'
const ENTITY_TYPE = 'inbound_message'

function asConversation(row: Record<string, unknown>): WatchdogConversation {
  return {
    id: row.id as string,
    account_id: row.account_id as string,
    contact_id: row.contact_id as string,
    user_id: row.user_id as string,
    ai_autoreply_disabled: row.ai_autoreply_disabled === true,
    ai_autoreply_override: row.ai_autoreply_override === true,
  }
}

function asInboundMessage(row: Record<string, unknown>): WatchdogInboundMessage {
  return {
    id: row.id as string,
    conversation_id: row.conversation_id as string,
    content_text: (row.content_text as string | null) ?? null,
    content_type: (row.content_type as string) ?? 'text',
    message_id: (row.message_id as string | null) ?? null,
    created_at: row.created_at as string,
  }
}

/** Supabase adapter for {@link DispatchWatchdogDb}. */
export function createSupabaseDispatchWatchdogDb(
  client: SupabaseClient,
): DispatchWatchdogDb {
  return {
    async listRecentCustomerMessages(sinceIso, limit) {
      try {
        const { data, error } = await client
          .from('messages')
          .select('id, conversation_id, content_text, content_type, message_id, created_at')
          .eq('sender_type', 'customer')
          .gte('created_at', sinceIso)
          .order('created_at', { ascending: false })
          .limit(limit)
        if (error) {
          console.error('[dispatch-watchdog] listRecentCustomerMessages failed:', error)
          return []
        }
        return (data ?? []).map((row) =>
          asInboundMessage(row as Record<string, unknown>),
        )
      } catch (err) {
        console.error('[dispatch-watchdog] listRecentCustomerMessages threw:', err)
        return []
      }
    },

    async getConversation(conversationId) {
      try {
        const { data, error } = await client
          .from('conversations')
          .select('id, account_id, contact_id, user_id, ai_autoreply_disabled, ai_autoreply_override')
          .eq('id', conversationId)
          .maybeSingle()
        if (error) {
          console.error('[dispatch-watchdog] getConversation failed:', error)
          return null
        }
        if (!data) return null
        return asConversation(data as Record<string, unknown>)
      } catch (err) {
        console.error('[dispatch-watchdog] getConversation threw:', err)
        return null
      }
    },

    async hasReplyAfter(conversationId, afterIso) {
      try {
        const { data, error } = await client
          .from('messages')
          .select('id')
          .eq('conversation_id', conversationId)
          .in('sender_type', ['bot', 'agent'])
          .gt('created_at', afterIso)
          .limit(1)
        if (error) {
          console.error('[dispatch-watchdog] hasReplyAfter failed:', error)
          return false
        }
        return (data?.length ?? 0) > 0
      } catch (err) {
        console.error('[dispatch-watchdog] hasReplyAfter threw:', err)
        return false
      }
    },

    async hasAutoReplyUsageAfter(conversationId, afterIso) {
      try {
        const { data, error } = await client
          .from('ai_usage_log')
          .select('id')
          .eq('conversation_id', conversationId)
          .eq('mode', 'auto_reply')
          .gt('created_at', afterIso)
          .limit(1)
        if (error) {
          console.error('[dispatch-watchdog] hasAutoReplyUsageAfter failed:', error)
          return false
        }
        return (data?.length ?? 0) > 0
      } catch (err) {
        console.error('[dispatch-watchdog] hasAutoReplyUsageAfter threw:', err)
        return false
      }
    },

    async hasDispatchAttempt(messageId) {
      try {
        const { data, error } = await client
          .from('audit_log')
          .select('id')
          .eq('action', DISPATCH_ATTEMPT_ACTION)
          .eq('entity_type', ENTITY_TYPE)
          .eq('entity_id', messageId)
          .limit(1)
        if (error) {
          console.error('[dispatch-watchdog] hasDispatchAttempt failed:', error)
          return false
        }
        return (data?.length ?? 0) > 0
      } catch (err) {
        console.error('[dispatch-watchdog] hasDispatchAttempt threw:', err)
        return false
      }
    },

    async countWatchdogAttempts(messageId) {
      try {
        const { count, error } = await client
          .from('audit_log')
          .select('id', { count: 'exact', head: true })
          .eq('action', WATCHDOG_ACTION)
          .eq('entity_type', ENTITY_TYPE)
          .eq('entity_id', messageId)
        if (error) {
          console.error('[dispatch-watchdog] countWatchdogAttempts failed:', error)
          return 0
        }
        return count ?? 0
      } catch (err) {
        console.error('[dispatch-watchdog] countWatchdogAttempts threw:', err)
        return 0
      }
    },

    async recordWatchdogAttempt(input) {
      try {
        const { error } = await client.from('audit_log').insert({
          account_id: input.accountId,
          action: WATCHDOG_ACTION,
          entity_type: ENTITY_TYPE,
          entity_id: input.messageId,
          details: {
            meta_message_id: input.metaMessageId,
            conversation_id: input.conversationId,
            source: 'dispatch-watchdog',
          },
        })
        if (error) {
          console.error('[dispatch-watchdog] recordWatchdogAttempt failed:', error)
          return false
        }
        return true
      } catch (err) {
        console.error('[dispatch-watchdog] recordWatchdogAttempt threw:', err)
        return false
      }
    },
  }
}

/**
 * One watchdog pass: find stuck customer messages and re-dispatch
 * them to the AI. Never throws — every failure is logged and the
 * summary reports what happened.
 */
export async function runDispatchWatchdog(
  db: DispatchWatchdogDb,
  deps: DispatchWatchdogDeps = {},
): Promise<DispatchWatchdogSummary> {
  const dispatch = deps.dispatch ?? dispatchInboundToAiReply
  const sendKeywordFallback =
    deps.sendKeywordFallback ?? sendKeywordFallbackIfNoReply
  const now = deps.now ?? (() => new Date())
  const windowMinutes = deps.windowMinutes ?? 120
  const minAgeMinutes = deps.minAgeMinutes ?? 5
  const maxAttempts = deps.maxAttemptsPerMessage ?? 2
  const maxMessages = deps.maxMessagesPerTick ?? 100
  const maxConversations = deps.maxConversationsPerTick ?? 20

  const summary: DispatchWatchdogSummary = {
    checked: 0,
    redispatched: 0,
    fallbackSent: 0,
    skipped: 0,
  }

  const nowDate = now()
  const windowStartIso = new Date(
    nowDate.getTime() - windowMinutes * 60_000,
  ).toISOString()
  const minAgeIso = new Date(
    nowDate.getTime() - minAgeMinutes * 60_000,
  ).toISOString()

  let recent: WatchdogInboundMessage[]
  try {
    recent = await db.listRecentCustomerMessages(windowStartIso, maxMessages)
  } catch (err) {
    console.error('[dispatch-watchdog] scan failed:', err)
    return summary
  }

  // Latest unanswered-candidate message per conversation only (the
  // list is newest-first, so the first row per conversation wins):
  // a burst re-dispatches once, against the latest text.
  const latestByConversation = new Map<string, WatchdogInboundMessage>()
  for (const msg of recent) {
    if (!latestByConversation.has(msg.conversation_id)) {
      latestByConversation.set(msg.conversation_id, msg)
    }
  }
  const candidates = [...latestByConversation.values()]
    // Minimum age: a dispatch that is merely slow is never raced.
    .filter((msg) => msg.created_at <= minAgeIso)
    // The AI gate only dispatches on text/audio; a message with no
    // text has nothing to reply to or fall back on.
    .filter((msg) => (msg.content_text ?? '').trim().length > 0)
    // Longest-waiting first.
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .slice(0, maxConversations)

  for (const msg of candidates) {
    summary.checked += 1
    try {
      const conv = await db.getConversation(msg.conversation_id)
      // Stay focused on AI-ON chats. The dispatcher re-checks its
      // own gates (AI-OFF / assigned / blocked) before sending, so
      // this is a focus filter, not the safety boundary.
      if (!conv || conv.ai_autoreply_disabled) {
        summary.skipped += 1
        continue
      }

      // Already answered (bot or owner)? Never re-dispatch.
      if (await db.hasReplyAfter(conv.id, msg.created_at)) {
        summary.skipped += 1
        continue
      }
      // The model already ran for this message (reply send may have
      // failed instead — a different failure, not a lost dispatch).
      if (await db.hasAutoReplyUsageAfter(conv.id, msg.created_at)) {
        summary.skipped += 1
        continue
      }
      // The original dispatch was attempted (marker present) — its
      // silence is a different failure, not the watchdog's to retry.
      if (await db.hasDispatchAttempt(msg.id)) {
        summary.skipped += 1
        continue
      }
      // Max 2 watchdog attempts per message — never a third.
      const attempts = await db.countWatchdogAttempts(msg.id)
      if (attempts >= maxAttempts) {
        summary.skipped += 1
        continue
      }

      // Race guard: re-check for a reply IMMEDIATELY before
      // dispatching, so a reply that landed between the scan and
      // this moment can never double-send.
      if (await db.hasReplyAfter(conv.id, msg.created_at)) {
        summary.skipped += 1
        continue
      }

      // Record the attempt BEFORE dispatching, so a concurrent tick
      // sees it and the per-message bound holds even if this
      // process dies mid-dispatch. If the marker can't be written,
      // skip — the bound can't be enforced without it.
      const recorded = await db.recordWatchdogAttempt({
        accountId: conv.account_id,
        messageId: msg.id,
        conversationId: conv.id,
        metaMessageId: msg.message_id,
      })
      if (!recorded) {
        summary.skipped += 1
        continue
      }

      try {
        await dispatch({
          accountId: conv.account_id,
          conversationId: conv.id,
          contactId: conv.contact_id,
          configOwnerUserId: conv.user_id,
          inboundMessageId: msg.message_id ?? undefined,
        })
      } catch (err) {
        // The real dispatcher never throws; a failure here must
        // not kill the tick — the fallback below still runs.
        console.error(
          '[dispatch-watchdog] re-dispatch threw for message',
          msg.id,
          err,
        )
      }
      summary.redispatched += 1

      // Did the re-dispatch produce a reply? If not, the keyword
      // fallback is the last resort — it has its own
      // still-latest / has-reply guards.
      const replied = await db.hasReplyAfter(conv.id, msg.created_at)
      if (!replied && sendKeywordFallback) {
        try {
          // Resolved here, not at the top: tests inject a fake
          // fallback and must never need a real Supabase client.
          const fallbackDb = deps.fallbackDb ?? supabaseAdmin()
          const outcome = await sendKeywordFallback(fallbackDb, {
            accountId: conv.account_id,
            conversationId: conv.id,
            contactId: conv.contact_id,
            userId: conv.user_id,
            // The fallback compares this against the `message_id`
            // (Meta wamid) of the latest customer message — it must
            // be the wamid, NOT the messages.id UUID, or the
            // fallback always concludes "not latest" and skips.
            inboundMessageId: msg.message_id ?? '',
            inboundText: msg.content_text as string,
            inboundCreatedAt: msg.created_at,
          })
          if (outcome === 'sent' || outcome === 'sent_generic') {
            summary.fallbackSent += 1
          }
        } catch (err) {
          console.error(
            '[dispatch-watchdog] keyword fallback threw for message',
            msg.id,
            err,
          )
        }
      }
    } catch (err) {
      // One bad candidate never kills the tick.
      console.error(
        '[dispatch-watchdog] candidate failed, continuing:',
        msg.id,
        err,
      )
      summary.skipped += 1
    }
  }

  return summary
}
