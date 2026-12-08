/**
 * Per-chat message scheduling (Phase 6, Worker D, feature 1).
 *
 * An agent schedules a text message in a specific chat for a later
 * time. Rows live in `scheduled_chat_messages` (migration 080):
 * status `draft` = scheduled and awaiting its time, `sent`,
 * `cancelled`, `failed`. A draft whose `scheduled_at` has arrived
 * is "due" and is picked up by the cron-style runner
 * (`GET /api/ops/scheduled-messages/run-due`).
 *
 * Sending follows the SAME 24-hour customer-service window rule as
 * the follow-ups runner (src/lib/follow-ups/): free-form text may
 * only go out inside 24h of the customer's last message. Outside
 * the window the row is LEFT as `draft` (queued, never sent, never
 * failed silently) so a later tick — or a fresh window — can still
 * deliver it. A send error while the window is open marks the row
 * `failed` (it will not retry on its own; the agent re-schedules).
 *
 * PAYMENT GUARD — the FAQ payment guard (inbound-menu.ts
 * PAYMENT_CONFIRMATION_RE) and the voice-ordering payment guard
 * (VOICE_ORDER_PAYMENT_CONFIRMATION_RE) must keep working: a
 * scheduled message whose body matches the payment-confirmation
 * pattern is NEVER sent by this runner and NEVER reclassified —
 * it stays `draft` and is counted as skipped, because a payment
 * confirmation belongs to the payment-proof flow, not to a
 * scheduled send. The regex below is a deliberate copy of
 * PAYMENT_CONFIRMATION_RE (not exported there — do not "fix" by
 * importing; the copy is deliberate, same as voice-ordering.ts).
 * Keep the three in sync.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingTableError } from '@/lib/sales/db';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { isWithinWindow } from '@/lib/follow-ups/eligibility';

export type ScheduledMessageStatus =
  | 'draft'
  | 'sent'
  | 'cancelled'
  | 'failed';

/** Meta's free-form text cap for a single WhatsApp text message. */
export const SCHEDULED_MESSAGE_MAX_BODY_LENGTH = 4096;

/** Max due rows processed per runner tick (same budget as follow-ups). */
export const SCHEDULED_RUN_BUDGET = 50;

export interface ScheduledMessageRow {
  id: string;
  account_id: string;
  conversation_id: string;
  contact_id: string;
  body: string;
  scheduled_at: string;
  status: ScheduledMessageStatus;
  sent_at: string | null;
  created_at: string;
}

export interface ScheduledMessageInsert {
  account_id: string;
  conversation_id: string;
  contact_id: string;
  body: string;
  scheduled_at: string;
}

/**
 * Duplicated from src/lib/marketing/inbound-menu.ts
 * PAYMENT_CONFIRMATION_RE (not exported there — do not "fix" by
 * importing; the copy is deliberate). "payment kar di hai" /
 * "screenshot bhej di" — the customer is CONFIRMING a payment, not
 * asking for a scheduled message to be sent.
 */
export const SCHEDULED_PAYMENT_CONFIRMATION_RE =
  /\b(payment|paid|paisa|paisay|screenshot|amount)\b[\s\S]{0,40}\b(kar di(ya|a)?|bhej di(ya|a)?|de di(ya|a)?|done|ho ?ga(y|ya|i)|sent|paid)\b/i;

/** True when the body looks like a payment confirmation. */
export function isPaymentConfirmation(body: string): boolean {
  return SCHEDULED_PAYMENT_CONFIRMATION_RE.test(body);
}

export type ScheduleValidationError =
  | 'body_required'
  | 'body_too_long'
  | 'scheduled_at_required'
  | 'scheduled_at_invalid'
  | 'scheduled_at_past';

/**
 * Pure: validate a schedule request. `scheduled_at` must parse and
 * lie in the future (a 60s grace covers clock skew between the
 * agent's browser and the server).
 */
export function validateScheduledMessage(
  body: unknown,
  scheduledAt: unknown,
  now: number = Date.now(),
): ScheduleValidationError | null {
  if (typeof body !== 'string' || !body.trim()) return 'body_required';
  if (body.length > SCHEDULED_MESSAGE_MAX_BODY_LENGTH) return 'body_too_long';
  if (typeof scheduledAt !== 'string' || !scheduledAt.trim()) {
    return 'scheduled_at_required';
  }
  const at = new Date(scheduledAt).getTime();
  if (Number.isNaN(at)) return 'scheduled_at_invalid';
  if (at < now - 60_000) return 'scheduled_at_past';
  return null;
}

/**
 * Pure: which rows are due at `now` — drafts whose scheduled time
 * has arrived, oldest first, capped at the run budget.
 */
export function selectDueScheduledMessages(
  rows: readonly ScheduledMessageRow[],
  now: number = Date.now(),
  limit: number = SCHEDULED_RUN_BUDGET,
): ScheduledMessageRow[] {
  return rows
    .filter(
      (row) =>
        row.status === 'draft' &&
        !Number.isNaN(new Date(row.scheduled_at).getTime()) &&
        new Date(row.scheduled_at).getTime() <= now,
    )
    .sort(
      (a, b) =>
        new Date(a.scheduled_at).getTime() - new Date(b.scheduled_at).getTime(),
    )
    .slice(0, limit);
}

// ============================================================
// Runner (cron side) — DB port + processing
// ============================================================

export interface ScheduledConversationContext {
  contact_id: string;
  /** Customer's most recent inbound message, or null. */
  last_inbound_at: string | null;
  is_blocked: boolean;
}

/** Minimal DB port — implemented by SupabaseScheduledMessagesDb. */
export interface ScheduledMessagesDb {
  listDue(nowIso: string, limit: number): Promise<ScheduledMessageRow[]>;
  getConversationContext(
    conversationId: string,
  ): Promise<ScheduledConversationContext | null>;
  getAccountOwnerUserId(accountId: string): Promise<string | null>;
  insertScheduledMessage(
    row: ScheduledMessageInsert,
  ): Promise<{ id: string } | null>;
  listScheduledMessages(
    accountId: string,
    conversationId?: string,
  ): Promise<ScheduledMessageRow[]>;
  updateScheduledMessage(
    id: string,
    patch: Partial<Pick<ScheduledMessageRow, 'status' | 'sent_at'>>,
  ): Promise<void>;
}

export type ScheduledMessageSender = (args: {
  accountId: string;
  userId: string;
  conversationId: string;
  contactId: string;
  text: string;
}) => Promise<{ whatsapp_message_id: string }>;

export type ScheduledSkipReason =
  | 'payment_confirmation'
  | 'blocked'
  | 'conversation_not_found'
  | 'send_error';

export interface ScheduledRunSummary {
  sent: number;
  /** Due but outside the 24h window — left as draft, still queued. */
  queued: number;
  /** Due but not sent and not queued (payment guard / blocked / error). */
  skipped: number;
  skippedReasons: Partial<Record<ScheduledSkipReason, number>>;
}

/**
 * Process due scheduled messages for one tick. Per row, in order:
 * payment-confirmation body → skip, LEAVE as draft (never send,
 * never reclassify); blocked contact → `cancelled`; no conversation
 * context → skip (leave draft, the data may land later); outside
 * the 24h window → leave as draft, count `queued`; send error →
 * `failed`; success → `sent` + sent_at.
 */
export async function processDueScheduledMessages(
  db: ScheduledMessagesDb,
  sender: ScheduledMessageSender,
  now: number = Date.now(),
): Promise<ScheduledRunSummary> {
  const summary: ScheduledRunSummary = {
    sent: 0,
    queued: 0,
    skipped: 0,
    skippedReasons: {},
  };
  const bump = (reason: ScheduledSkipReason): void => {
    summary.skipped += 1;
    summary.skippedReasons[reason] =
      (summary.skippedReasons[reason] ?? 0) + 1;
  };

  const due = await db.listDue(new Date(now).toISOString(), SCHEDULED_RUN_BUDGET);
  for (const row of due) {
    // Payment guard FIRST: never send, never reclassify.
    if (isPaymentConfirmation(row.body)) {
      bump('payment_confirmation');
      continue;
    }
    const context = await db.getConversationContext(row.conversation_id);
    if (!context) {
      bump('conversation_not_found');
      continue;
    }
    if (context.is_blocked) {
      await db.updateScheduledMessage(row.id, { status: 'cancelled' });
      bump('blocked');
      continue;
    }
    if (!isWithinWindow(context.last_inbound_at, now)) {
      // Window expired — queue, never send free-form text outside it.
      summary.queued += 1;
      continue;
    }
    const ownerUserId =
      (await db.getAccountOwnerUserId(row.account_id)) ?? '';
    try {
      await sender({
        accountId: row.account_id,
        userId: ownerUserId,
        conversationId: row.conversation_id,
        contactId: context.contact_id,
        text: row.body,
      });
    } catch (err) {
      console.error(
        '[scheduled-messages] send failed, marking failed:',
        err,
      );
      await db.updateScheduledMessage(row.id, { status: 'failed' });
      bump('send_error');
      continue;
    }
    await db.updateScheduledMessage(row.id, {
      status: 'sent',
      sent_at: new Date(now).toISOString(),
    });
    summary.sent += 1;
  }
  return summary;
}

// ============================================================
// Supabase adapter (thin — no business rules here)
// ============================================================

const SCHEDULED_COLUMNS =
  'id, account_id, conversation_id, contact_id, body, scheduled_at, status, sent_at, created_at';

function toRow(row: Record<string, unknown>): ScheduledMessageRow {
  return {
    id: row.id as string,
    account_id: row.account_id as string,
    conversation_id: row.conversation_id as string,
    contact_id: row.contact_id as string,
    body: row.body as string,
    scheduled_at: row.scheduled_at as string,
    status: row.status as ScheduledMessageStatus,
    sent_at: (row.sent_at as string | null) ?? null,
    created_at: row.created_at as string,
  };
}

export class SupabaseScheduledMessagesDb implements ScheduledMessagesDb {
  constructor(private readonly db: SupabaseClient = supabaseAdmin()) {}

  async listDue(nowIso: string, limit: number): Promise<ScheduledMessageRow[]> {
    const { data, error } = await this.db
      .from('scheduled_chat_messages')
      .select(SCHEDULED_COLUMNS)
      .eq('status', 'draft')
      .lte('scheduled_at', nowIso)
      .order('scheduled_at', { ascending: true })
      .limit(limit);
    if (error || !data) {
      if (error && !isMissingTableError(error)) {
        console.warn('[scheduled-messages] listDue failed:', error.message);
      }
      return [];
    }
    return (data as Record<string, unknown>[]).map(toRow);
  }

  async getConversationContext(
    conversationId: string,
  ): Promise<ScheduledConversationContext | null> {
    const { data, error } = await this.db
      .from('conversations')
      .select('contact_id')
      .eq('id', conversationId)
      .maybeSingle();
    if (error || !data) return null;
    const contactId = (data as { contact_id: string }).contact_id;
    const [contact, latest] = await Promise.all([
      this.db
        .from('contacts')
        .select('is_blocked')
        .eq('id', contactId)
        .maybeSingle(),
      this.db
        .from('messages')
        .select('created_at')
        .eq('conversation_id', conversationId)
        .eq('sender_type', 'customer')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);
    return {
      contact_id: contactId,
      last_inbound_at:
        (latest.data as { created_at?: string } | null)?.created_at ?? null,
      is_blocked:
        (contact.data as { is_blocked?: boolean } | null)?.is_blocked === true,
    };
  }

  async getAccountOwnerUserId(accountId: string): Promise<string | null> {
    const { data, error } = await this.db
      .from('accounts')
      .select('owner_user_id')
      .eq('id', accountId)
      .maybeSingle();
    if (error || !data) return null;
    return (data as { owner_user_id?: string | null }).owner_user_id ?? null;
  }

  async insertScheduledMessage(
    row: ScheduledMessageInsert,
  ): Promise<{ id: string } | null> {
    const { data, error } = await this.db
      .from('scheduled_chat_messages')
      .insert({ ...row, status: 'draft' })
      .select('id')
      .single();
    if (error || !data) return null;
    return { id: (data as { id: string }).id };
  }

  async listScheduledMessages(
    accountId: string,
    conversationId?: string,
  ): Promise<ScheduledMessageRow[]> {
    let query = this.db
      .from('scheduled_chat_messages')
      .select(SCHEDULED_COLUMNS)
      .eq('account_id', accountId)
      .order('scheduled_at', { ascending: false })
      .limit(100);
    if (conversationId) query = query.eq('conversation_id', conversationId);
    const { data, error } = await query;
    if (error || !data) return [];
    return (data as Record<string, unknown>[]).map(toRow);
  }

  async updateScheduledMessage(
    id: string,
    patch: Partial<Pick<ScheduledMessageRow, 'status' | 'sent_at'>>,
  ): Promise<void> {
    await this.db
      .from('scheduled_chat_messages')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('id', id);
  }
}

/** Default adapter instance for the API routes. */
export function createScheduledMessagesDb(): ScheduledMessagesDb {
  return new SupabaseScheduledMessagesDb();
}
