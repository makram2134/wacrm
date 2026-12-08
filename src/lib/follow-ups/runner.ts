/**
 * Auto follow-up runner — the cron-side orchestration.
 *
 * Two phases per tick (budgeted, max RUN_BUDGET rows each):
 *
 *   (a) schedule — scan conversations whose latest message is a
 *       recent customer price question and insert one follow_up
 *       scheduled for last-customer-message + 24h, when eligible;
 *   (a2) smart sequences (Feature 5, scheduleSmartSequences) —
 *       runs BEFORE (a): details-sent silence starts the
 *       10m/5m/30m cadence, a busy/pay-later promise starts the
 *       6h/24h cadence; one sequence per conversation per 7 days;
 *   (b) process due — for pending rows with scheduled_for <= now,
 *       re-check eligibility, then send via the Flows engine's
 *       `engineSendText` ONLY inside the 24h customer-service
 *       window; outside the window the row is marked `queued`
 *       (never sent, never failed silently — it waits for an
 *       approved template or a manual send inside a fresh window).
 *       A customer reply after scheduling cancels the pending step
 *       (stop-on-reply); a sent sequence step chains the next one.
 *
 * All database access goes through the `FollowUpsDb` port so this
 * module is unit-testable with a fake (runner.test.ts). The real
 * Supabase implementation lives in supabase-adapter.ts; the cron
 * route wires the two together with `engineSendText`.
 *
 * Safety notes:
 * - AI-on is the conservative effective check: account auto-reply
 *   on (`ai_configs.is_active` + `auto_reply_enabled`) AND the
 *   chat not paused (`conversations.ai_autoreply_disabled`) AND
 *   (pinned on via `ai_autoreply_override` OR no human assigned).
 *   It deliberately does NOT replicate the inbox switch's
 *   automation stand-down (see src/lib/ai/toggle.ts) — that needs
 *   the live automation list and is out of scope for the cron; a
 *   chat with active message automations is treated as AI-on here.
 * - A send that throws while the window is still open leaves the
 *   row `pending` so the next tick retries; once the window has
 *   expired the next tick queues it instead. Retries are therefore
 *   bounded by the window itself.
 */
import { isPriceQuestion } from './detection'
import { detectBusyPaymentIntent } from './intent'
import {
  buildSequenceText,
  firstStepDelayMs,
  hasNextStep,
  isDetailsMessage,
  isSequenceKind,
  messageHasServiceContext,
  nextStepDelayMs,
  BUSY_TRIGGER_LOOKBACK_MS,
  SEQUENCE_STALE_GRACE_MS,
  SILENT_TRIGGER_LOOKBACK_MS,
  type SequenceKind,
} from './sequences'
import {
  buildReminderText,
  checkEligibility,
  isRemindedRecently,
  isWithinWindow,
  isOrderStageName,
  isActiveOrderStatus,
  scheduledFor,
  PRICE_QUESTION_LOOKBACK_MS,
  RUN_BUDGET,
  type SkipReason,
} from './eligibility'
import type { StorePriceEntry } from '@/lib/store-prices'
import { lookupStorePrice } from '@/lib/store-prices'

export interface ConversationCandidate {
  id: string
  account_id: string
  contact_id: string
  ai_autoreply_disabled: boolean
  ai_autoreply_override: boolean
  assigned_agent_id: string | null
  last_message_at: string | null
}

export interface CustomerMessage {
  id: string
  content_text: string | null
  created_at: string
}

/** Latest message in a conversation, either direction. */
export interface ConversationMessage {
  id: string
  sender_type: string
  content_text: string | null
  created_at: string
}

export interface FollowUpRow {
  id: string
  account_id: string
  conversation_id: string
  contact_id: string
  service_name: string | null
  /** Migration 074 kind; absent (null) on pre-074 rows — treated as 'price_question'. */
  kind?: string | null
  /** Migration 074 prepared text; null means "use buildReminderText". */
  message_text?: string | null
  /** Smart-sequence step (1-based); null on pre-fragment rows — treated as 1. */
  step?: number | null
  scheduled_for: string
  status: string
  sent_at: string | null
  created_at: string
}

export interface FollowUpInsert {
  account_id: string
  conversation_id: string
  contact_id: string
  service_name: string | null
  trigger_message_id: string | null
  scheduled_for: string
  /** Migration 074 — omitted pre-074 (adapter retries without it). */
  kind?: string
  /** Migration 074 — prepared text for abandoned/upsell rows. */
  message_text?: string
  /** Smart-sequence step (1-based); omitted for one-shot reminders. */
  step?: number
}

/** One orders-table row the sales scheduler cares about. */
export interface SalesOrderRow {
  id: string
  account_id: string
  contact_id: string
  conversation_id: string
  service_name: string
  status: string
  payment_proof_message_id: string | null
  total_rs: number
  created_at: string
}

/** Minimal DB port — implemented by supabase-adapter.ts. */
export interface FollowUpsDb {
  listRecentConversations(sinceIso: string, limit: number): Promise<ConversationCandidate[]>
  getLatestCustomerMessage(conversationId: string): Promise<CustomerMessage | null>
  /** Latest message of either direction (smart-sequence triggers). */
  getLatestMessage(conversationId: string): Promise<ConversationMessage | null>
  /**
   * Recent messages (newest first) for the service-context check —
   * a busy message only starts a sequence inside a service
   * conversation. Never throws — [] on error.
   */
  listRecentMessages(conversationId: string, limit: number): Promise<ConversationMessage[]>
  getLatestInboundAt(conversationId: string): Promise<string | null>
  getContact(contactId: string): Promise<{ is_blocked: boolean } | null>
  getAiConfig(accountId: string): Promise<{ is_active: boolean; auto_reply_enabled: boolean } | null>
  getAccountOwnerUserId(accountId: string): Promise<string | null>
  /** A deal in an order stage for this conversation/contact. */
  hasOrderDeal(accountId: string, contactId: string, conversationId: string): Promise<boolean>
  /** An active row in the orders table (false when the table is absent). */
  hasActiveOrder(accountId: string, contactId: string, conversationId: string): Promise<boolean>
  /** Most recent follow-up (any status) for the conversation, or null. */
  getLatestFollowUp(conversationId: string): Promise<FollowUpRow | null>
  hasPendingFollowUp(conversationId: string): Promise<boolean>
  /** Returns null when the insert lost a race (partial unique index). */
  insertFollowUp(row: FollowUpInsert): Promise<{ id: string } | null>
  /**
   * Unpaid `order_placed` orders created before `beforeIso`
   * (payment proof still missing). Never throws — [] when the
   * orders table (or its new columns) is unavailable.
   */
  listAbandonedOrders(beforeIso: string, limit: number): Promise<SalesOrderRow[]>
  /**
   * `delivered` orders updated since `sinceIso`. Never throws —
   * [] when the orders table is unavailable.
   */
  listRecentlyDelivered(sinceIso: string, limit: number): Promise<SalesOrderRow[]>
  listDueFollowUps(nowIso: string, limit: number): Promise<FollowUpRow[]>
  getFollowUp(id: string): Promise<FollowUpRow | null>
  /** AI-toggle flags for one conversation (re-check at due time). */
  getConversationFlags(conversationId: string): Promise<Pick<ConversationCandidate, 'ai_autoreply_disabled' | 'ai_autoreply_override' | 'assigned_agent_id'> | null>
  updateFollowUp(id: string, patch: Partial<Pick<FollowUpRow, 'status' | 'sent_at'>>): Promise<void>
}

export type FollowUpSender = (args: {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  text: string
}) => Promise<{ whatsapp_message_id: string }>

export interface RunSummary {
  scheduled: number
  /** Smart-sequence step-1 rows scheduled this tick (subset of `scheduled`). */
  sequencesScheduled: number
  sent: number
  queued: number
  skipped: number
  skippedReasons: Partial<Record<SkipReason | 'send_error', number>>
  continued: boolean
}

type SkippedCounter = Pick<RunSummary, 'skipped' | 'skippedReasons'>

function bump(summary: SkippedCounter, reason: SkipReason | 'send_error'): void {
  summary.skipped += 1
  summary.skippedReasons[reason] = (summary.skippedReasons[reason] ?? 0) + 1
}

/**
 * Effective per-chat AI-on for the follow-up feature.
 * See the module header for why this is a conservative subset of
 * `isAiToggleOn` (src/lib/ai/toggle.ts).
 */
export function isAiOnForConversation(
  accountConfig: { is_active: boolean; auto_reply_enabled: boolean } | null,
  conv: Pick<ConversationCandidate, 'ai_autoreply_disabled' | 'ai_autoreply_override' | 'assigned_agent_id'>,
): boolean {
  if (!accountConfig || !accountConfig.is_active || !accountConfig.auto_reply_enabled) return false
  if (conv.ai_autoreply_disabled) return false
  if (conv.ai_autoreply_override) return true
  return conv.assigned_agent_id == null
}

export async function hasOrder(
  db: FollowUpsDb,
  accountId: string,
  contactId: string,
  conversationId: string,
): Promise<boolean> {
  if (await db.hasOrderDeal(accountId, contactId, conversationId)) return true
  // The orders table (migration 069) may not exist yet — the adapter
  // treats a missing table as "no orders", never a crash.
  return db.hasActiveOrder(accountId, contactId, conversationId)
}

/**
 * Phase (a): schedule new follow-ups for recent customer price
 * questions. `entries` is the store price list (from
 * `getStorePrices` — live list, verified fallback).
 */
export async function scheduleNewFollowUps(
  db: FollowUpsDb,
  entries: StorePriceEntry[],
  now: number = Date.now(),
): Promise<{ scheduled: number; skipped: number; skippedReasons: Partial<Record<SkipReason, number>> }> {
  const summary = { scheduled: 0, skipped: 0, skippedReasons: {} as Partial<Record<SkipReason, number>> }
  const since = new Date(now - PRICE_QUESTION_LOOKBACK_MS).toISOString()
  const conversations = await db.listRecentConversations(since, RUN_BUDGET)
  for (const conv of conversations) {
    const latest = await db.getLatestCustomerMessage(conv.id)
    if (!latest || !latest.content_text) continue
    // The trigger must be the customer's latest message, and recent.
    if (now - new Date(latest.created_at).getTime() > PRICE_QUESTION_LOOKBACK_MS) continue
    const { entry } = isPriceQuestion(latest.content_text, entries)
    if (!entry) {
      summary.skipped += 1
      summary.skippedReasons.not_price_question = (summary.skippedReasons.not_price_question ?? 0) + 1
      continue
    }

    const [contact, aiConfig, latestFollowUp, pending] = await Promise.all([
      db.getContact(conv.contact_id),
      db.getAiConfig(conv.account_id),
      db.getLatestFollowUp(conv.id),
      db.hasPendingFollowUp(conv.id),
    ])
    const reminded = latestFollowUp
      ? isRemindedRecently(latestFollowUp.sent_at ?? latestFollowUp.created_at, now)
      : false
    const order = await hasOrder(db, conv.account_id, conv.contact_id, conv.id)
    const reason = checkEligibility({
      isBlocked: contact?.is_blocked === true,
      aiOn: isAiOnForConversation(aiConfig, conv),
      hasOrder: order,
      alreadyPending: pending,
      remindedRecently: reminded,
      isPriceQuestion: true,
    })
    if (reason) {
      summary.skipped += 1
      summary.skippedReasons[reason] = (summary.skippedReasons[reason] ?? 0) + 1
      continue
    }

    const inserted = await db.insertFollowUp({
      account_id: conv.account_id,
      conversation_id: conv.id,
      contact_id: conv.contact_id,
      service_name: entry.name,
      trigger_message_id: latest.id,
      scheduled_for: scheduledFor(latest.created_at).toISOString(),
    })
    // null = lost the race to the partial unique index (another tick
    // scheduled first) — that row is the reminder; count as skipped.
    if (!inserted) {
      summary.skipped += 1
      summary.skippedReasons.already_pending = (summary.skippedReasons.already_pending ?? 0) + 1
      continue
    }
    summary.scheduled += 1
  }
  return summary
}

/**
 * Phase (a2): schedule smart sequences (Feature 5).
 *
 * Runs BEFORE the legacy price-question scheduler so a conversation
 * that already got service details takes the aggressive sequence
 * instead of the 24h reminder — the legacy phase then sees the
 * pending sequence row and stands down (`already_pending`).
 *
 * Triggers, evaluated on the conversation's LATEST message:
 *   silent_after_details — latest message is an OUTBOUND service
 *     details + pricing message (names a real service + a rupee
 *     figure) and the customer has gone silent since.
 *   busy_payment_pending — latest message is an INBOUND busy /
 *     pay-later / confirm-later promise AND the recent conversation
 *     is about a real store service.
 *
 * Guards (same as the legacy phase, plus the 7-day reconciliation):
 * blocked, AI-off, an order already exists, a pending follow-up
 * already exists, or ANY follow-up sent/created inside 7 days —
 * one sequence per conversation per 7 days. Steps inside an active
 * sequence are continuations, not new reminders, so chaining in
 * processDueFollowUps bypasses the 7-day check.
 */
export async function scheduleSmartSequences(
  db: FollowUpsDb,
  entries: StorePriceEntry[],
  now: number = Date.now(),
): Promise<{ scheduled: number; skipped: number; skippedReasons: Partial<Record<SkipReason, number>> }> {
  const summary = { scheduled: 0, skipped: 0, skippedReasons: {} as Partial<Record<SkipReason, number>> }
  const lookbackMs = Math.max(SILENT_TRIGGER_LOOKBACK_MS, BUSY_TRIGGER_LOOKBACK_MS)
  const since = new Date(now - lookbackMs).toISOString()
  const conversations = await db.listRecentConversations(since, RUN_BUDGET)
  for (const conv of conversations) {
    const latest = await db.getLatestMessage(conv.id)
    if (!latest || !latest.content_text) continue
    const triggerAt = new Date(latest.created_at).getTime()
    if (Number.isNaN(triggerAt)) continue

    // --- work out which sequence (if any) this latest message starts
    let kind: SequenceKind | null = null
    let serviceName: string | null = null
    if (latest.sender_type === 'customer') {
      const intent = detectBusyPaymentIntent(latest.content_text)
      if (!intent) continue
      // A busy message only starts a sequence inside a service
      // conversation — check the recent history for service context.
      const recent = await db.listRecentMessages(conv.id, 20)
      const hasContext = recent.some((m) =>
        m.content_text ? messageHasServiceContext(m.content_text, entries) : false,
      )
      if (!hasContext) continue
      kind = 'busy_payment_pending'
    } else {
      if (!isDetailsMessage(latest.content_text, entries)) continue
      kind = 'silent_after_details'
      serviceName = lookupStorePrice(entries, latest.content_text)?.name ?? null
    }

    // --- stale trigger: step 1 should have fired long ago (cron was down).
    // (No separate per-kind lookback cut-off here: a trigger older
    // than its lookback is exactly a stale one — step-1 due is more
    // than the 1h grace in the past — so the check below counts it
    // as `stale_trigger` instead of dropping it silently.)

    // --- stale trigger: step 1 should have fired long ago (cron was down)
    const step1Due = triggerAt + firstStepDelayMs(kind)
    if (step1Due < now - SEQUENCE_STALE_GRACE_MS) {
      summary.skipped += 1
      summary.skippedReasons.stale_trigger = (summary.skippedReasons.stale_trigger ?? 0) + 1
      continue
    }

    const [contact, aiConfig, latestFollowUp, pending] = await Promise.all([
      db.getContact(conv.contact_id),
      db.getAiConfig(conv.account_id),
      db.getLatestFollowUp(conv.id),
      db.hasPendingFollowUp(conv.id),
    ])
    const reminded = latestFollowUp
      ? isRemindedRecently(latestFollowUp.sent_at ?? latestFollowUp.created_at, now)
      : false
    const order = await hasOrder(db, conv.account_id, conv.contact_id, conv.id)
    const reason = checkEligibility({
      isBlocked: contact?.is_blocked === true,
      aiOn: isAiOnForConversation(aiConfig, conv),
      hasOrder: order,
      alreadyPending: pending,
      remindedRecently: reminded,
      isPriceQuestion: true,
    })
    if (reason) {
      summary.skipped += 1
      summary.skippedReasons[reason] = (summary.skippedReasons[reason] ?? 0) + 1
      continue
    }

    const inserted = await db.insertFollowUp({
      account_id: conv.account_id,
      conversation_id: conv.id,
      contact_id: conv.contact_id,
      service_name: serviceName,
      trigger_message_id: latest.id,
      scheduled_for: new Date(step1Due).toISOString(),
      kind,
      message_text: buildSequenceText(kind, 1, serviceName),
      step: 1,
    })
    if (!inserted) {
      summary.skipped += 1
      summary.skippedReasons.already_pending = (summary.skippedReasons.already_pending ?? 0) + 1
      continue
    }
    summary.scheduled += 1
  }
  return summary
}

/**
 * Phase (b): process due follow-ups. Re-checks eligibility at due
 * time (blocked? AI off? order placed since scheduling? window?),
 * sends inside the window, queues outside it.
 */
export async function processDueFollowUps(
  db: FollowUpsDb,
  sender: FollowUpSender,
  now: number = Date.now(),
): Promise<Omit<RunSummary, 'scheduled' | 'continued' | 'sequencesScheduled'>> {
  const summary: Omit<RunSummary, 'scheduled' | 'continued' | 'sequencesScheduled'> = {
    sent: 0,
    queued: 0,
    skipped: 0,
    skippedReasons: {},
  }
  const due = await db.listDueFollowUps(new Date(now).toISOString(), RUN_BUDGET)
  for (const row of due) {
    const [contact, aiConfig, order, lastInboundAt] = await Promise.all([
      db.getContact(row.contact_id),
      db.getAiConfig(row.account_id),
      hasOrder(db, row.account_id, row.contact_id, row.conversation_id),
      db.getLatestInboundAt(row.conversation_id),
    ])
    // STOP-ON-REPLY: the customer replied after this step was
    // scheduled — the sequence ends here and the AI answers the
    // reply per the conversation instead. Any pending step for a
    // conversation the customer has re-entered is cancelled, never
    // sent. (This also protects the payment-proof flow: a payment
    // screenshot sent after scheduling cancels the nudge.)
    if (
      lastInboundAt &&
      row.created_at &&
      new Date(lastInboundAt).getTime() > new Date(row.created_at).getTime()
    ) {
      await db.updateFollowUp(row.id, { status: 'cancelled' })
      bump(summary, 'customer_replied')
      continue
    }
    // Window check needs the conversation's AI flags; re-read them
    // (they may have changed since scheduling).
    const conv = await db.getConversationFlags(row.conversation_id)
    // Sales kinds (migration 074) bypass the price-question gate:
    // the open order IS the abandoned trigger, and a delivered
    // order is EXPECTED for an upsell — an existing order must not
    // disqualify them. Blocked / AI-off still apply to every kind.
    const isSalesKind =
      row.kind === 'abandoned_order' || row.kind === 'upsell_after_delivery'
    const reason = checkEligibility({
      isBlocked: contact?.is_blocked === true,
      aiOn: conv ? isAiOnForConversation(aiConfig, conv) : false,
      hasOrder: isSalesKind ? false : order,
      alreadyPending: false,
      remindedRecently: false,
      isPriceQuestion: true,
    })
    if (reason) {
      await db.updateFollowUp(row.id, { status: 'skipped' })
      bump(summary, reason)
      continue
    }
    if (!isWithinWindow(lastInboundAt, now)) {
      // Window expired and no approved follow-up template exists —
      // queue, never send free-form text outside the window.
      await db.updateFollowUp(row.id, { status: 'queued' })
      summary.queued += 1
      continue
    }
    const ownerUserId = (await db.getAccountOwnerUserId(row.account_id)) ?? ''
    try {
      await sender({
        accountId: row.account_id,
        userId: ownerUserId,
        conversationId: row.conversation_id,
        contactId: row.contact_id,
        // Sales rows carry their prepared text; price-question rows
        // fall back to the standard reminder.
        text: row.message_text ?? buildReminderText(row.service_name),
      })
    } catch (err) {
      // Send failed while the window is open: leave pending so the
      // next tick retries; the window bounds the retries. Never
      // silently drop the row.
      console.error('[follow-ups] send failed, will retry next tick:', err)
      bump(summary, 'send_error')
      continue
    }
    await db.updateFollowUp(row.id, { status: 'sent', sent_at: new Date(now).toISOString() })
    summary.sent += 1
    // CHAIN THE SEQUENCE: a sent sequence step schedules the next
    // one (the one-pending-per-conversation index is free now that
    // this row is sent). Steps are continuations of the same
    // reminder, so chaining bypasses the 7-day cap — the cap was
    // already enforced when the sequence STARTED. A chain insert
    // that loses a race (null) just means another tick chained
    // first; the sequence continues from that row.
    if (row.kind && isSequenceKind(row.kind)) {
      const step = row.step ?? 1
      if (hasNextStep(row.kind, step)) {
        const nextStep = step + 1
        const chained = await db.insertFollowUp({
          account_id: row.account_id,
          conversation_id: row.conversation_id,
          contact_id: row.contact_id,
          service_name: row.service_name,
          trigger_message_id: null,
          scheduled_for: new Date(now + nextStepDelayMs(row.kind, step)).toISOString(),
          kind: row.kind,
          message_text: buildSequenceText(row.kind, nextStep, row.service_name),
          step: nextStep,
        })
        if (!chained) {
          console.warn('[follow-ups] sequence chain insert lost a race, continuing:', row.id)
        }
      }
    }
  }
  return summary
}

/** One cron tick: schedule new + process due. */
export async function runFollowUps(
  db: FollowUpsDb,
  entries: StorePriceEntry[],
  sender: FollowUpSender,
  now: number = Date.now(),
): Promise<RunSummary> {
  // Smart sequences FIRST: a conversation that already got service
  // details takes the aggressive sequence; the legacy phase then
  // sees the pending sequence row and stands down.
  const sequences = await scheduleSmartSequences(db, entries, now)
  const scheduled = await scheduleNewFollowUps(db, entries, now)
  const processed = await processDueFollowUps(db, sender, now)
  return {
    scheduled: scheduled.scheduled + sequences.scheduled,
    sequencesScheduled: sequences.scheduled,
    sent: processed.sent,
    queued: processed.queued,
    skipped: scheduled.skipped + sequences.skipped + processed.skipped,
    skippedReasons: mergeReasons(
      mergeReasons(scheduled.skippedReasons, sequences.skippedReasons),
      processed.skippedReasons,
    ),
    continued: false,
  }
}

function mergeReasons(
  a: Partial<Record<SkipReason | 'send_error', number>>,
  b: Partial<Record<SkipReason | 'send_error', number>>,
): Partial<Record<SkipReason | 'send_error', number>> {
  const out: Partial<Record<SkipReason | 'send_error', number>> = { ...a }
  for (const [k, v] of Object.entries(b)) {
    const key = k as SkipReason | 'send_error'
    out[key] = (out[key] ?? 0) + (v ?? 0)
  }
  return out
}

// Re-exported for the adapter (order-stage / order-status matching
// lives in eligibility.ts; the adapter uses these helpers so the
// SQL-side filter and the pure logic can never drift apart).
export { isOrderStageName, isActiveOrderStatus }
