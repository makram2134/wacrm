/**
 * Sales follow-ups — abandoned orders + post-delivery upsells.
 *
 * Runs on the EXISTING follow-ups cron tick (see
 * src/app/api/follow-ups/run-due/route.ts): after the
 * price-question scheduler, this module scans the orders table
 * and schedules one follow_up row per eligible order, reusing the
 * follow_ups table with migration-074 `kind` + `message_text`.
 * Sending stays in the existing processDueFollowUps (runner.ts) —
 * there is no second sender.
 *
 * Tone: short, friendly Roman-Urdu/English mix, same register as
 * the price-question reminder (eligibility.ts buildReminderText)
 * but distinct wording — a nudge about an unpaid order, and a
 * suggestion after a delivery. Prices quoted here are ONLY the
 * order's own total or a verified store price (never invented).
 */
import {
  checkEligibility,
  isRemindedRecently,
  RUN_BUDGET,
  type SkipReason,
} from '@/lib/follow-ups/eligibility'
import {
  isAiOnForConversation,
  mapWithConcurrency,
  RUN_CONCURRENCY,
  type FollowUpsDb,
  type SalesOrderRow,
} from '@/lib/follow-ups/runner'
import type { StorePriceEntry } from '@/lib/store-prices'

/** An order counts as abandoned once it is this old without payment proof. */
export const ABANDONED_REMIND_AFTER_MS = 6 * 60 * 60 * 1000

/** Upsell window: only orders delivered within the last 48h. */
export const UPSELL_LOOKBACK_MS = 48 * 60 * 60 * 1000

/** Minimal order shape the pure decision helpers need. */
export interface RecoveryOrderInput {
  status: string
  payment_proof_message_id: string | null
  created_at: string
  updated_at?: string | null
}

/**
 * Abandoned: order placed, still no payment proof, created more
 * than 6h ago. Anything else (paid, delivered, cancelled, fresh)
 * is not a reminder.
 */
export function shouldRemindAbandoned(
  order: RecoveryOrderInput,
  nowMs: number = Date.now(),
): boolean {
  if (order.status !== 'order_placed') return false
  if (order.payment_proof_message_id) return false
  const created = new Date(order.created_at).getTime()
  if (Number.isNaN(created)) return false
  return nowMs - created > ABANDONED_REMIND_AFTER_MS
}

/**
 * Upsell: the order was delivered. When `updated_at` is known it
 * must be inside the 48h upsell window (the DB query already
 * restricts to that window; this is the pure double-check).
 */
export function shouldQueueUpsell(
  order: RecoveryOrderInput,
  nowMs: number = Date.now(),
): boolean {
  if (order.status !== 'delivered') return false
  if (!order.updated_at) return true
  const updated = new Date(order.updated_at).getTime()
  if (Number.isNaN(updated)) return false
  return nowMs - updated < UPSELL_LOOKBACK_MS
}

/**
 * Abandoned-order nudge. Names only the service the customer
 * actually ordered and its real total — never a new price.
 */
export function buildAbandonedText(serviceName: string, totalRs: number): string {
  return (
    `Salam! Aap ne ${serviceName} ka order place kiya tha (Rs ${totalRs}) — ` +
    `payment abhi pending hai. Payment ka screenshot bhej dein to order foran start kar dete hain. Shukriya!`
  )
}

/**
 * Post-delivery upsell. A suggestion, not a hard sell — names the
 * delivered service and one related service with its verified
 * price. Distinct wording from the price-question reminder.
 */
export function buildUpsellText(
  serviceName: string,
  relatedName: string,
  relatedPriceRs: number,
): string {
  return (
    `Shukriya! Aap ka ${serviceName} deliver ho gaya — umeed hai pasand aaya hoga. ` +
    `${relatedName} bhi try karein, sirf Rs ${relatedPriceRs} mein. Order karna ho to yahin reply karein!`
  )
}

/**
 * Pick the upsell suggestion for a delivered service: another
 * service from the same category first (most relevant), otherwise
 * any other verified service. Returns the service name + its
 * lowest verified tier. Null when the list has nothing else to
 * suggest — the upsell is skipped rather than invented.
 */
export function pickUpsellSuggestion(
  serviceName: string,
  entries: StorePriceEntry[],
): { name: string; priceRs: number } | null {
  const current = entries.find((e) => e.name === serviceName)
  const sameCategory = current
    ? entries.filter((e) => e.category === current.category && e.name !== serviceName)
    : []
  const pool =
    sameCategory.length > 0
      ? sameCategory
      : entries.filter((e) => e.name !== serviceName)
  if (pool.length === 0) return null
  const pick = pool[0]
  return { name: pick.name, priceRs: pick.prices[0] }
}

export interface SalesScheduleSummary {
  abandonedScheduled: number
  upsellScheduled: number
  skipped: number
  skippedReasons: Partial<Record<SkipReason, number>>
}

function emptySummary(): SalesScheduleSummary {
  return { abandonedScheduled: 0, upsellScheduled: 0, skipped: 0, skippedReasons: {} }
}

function bump(
  summary: SalesScheduleSummary,
  reason: SkipReason,
): void {
  summary.skipped += 1
  summary.skippedReasons[reason] = (summary.skippedReasons[reason] ?? 0) + 1
}

interface SalesFollowUpDraft {
  kind: 'abandoned_order' | 'upsell_after_delivery'
  messageText: string
}

/**
 * Shared per-order gate for both sales kinds. The order IS the
 * trigger, so — unlike price-question rows — an existing order
 * never disqualifies: eligibility is checked with hasOrder false
 * and isPriceQuestion true (see the matching bypass in
 * processDueFollowUps). Blocked contacts, AI-off chats, a pending
 * row, and a reminder inside 7 days still skip. Returns this
 * order's partial summary (the caller merges); orders are
 * independent, so they are scheduled concurrently (bounded).
 */
async function scheduleOne(
  db: FollowUpsDb,
  order: SalesOrderRow,
  draft: SalesFollowUpDraft,
  now: number,
): Promise<SalesScheduleSummary> {
  const summary = emptySummary()
  const [contact, aiConfig, latestFollowUp, pending] = await Promise.all([
    db.getContact(order.contact_id),
    db.getAiConfig(order.account_id),
    db.getLatestFollowUp(order.conversation_id),
    db.hasPendingFollowUp(order.conversation_id),
  ])
  const reminded = latestFollowUp
    ? isRemindedRecently(latestFollowUp.sent_at ?? latestFollowUp.created_at, now)
    : false
  const flags = await db.getConversationFlags(order.conversation_id)
  const reason = checkEligibility({
    isBlocked: contact?.is_blocked === true,
    aiOn: flags ? isAiOnForConversation(aiConfig, flags) : false,
    hasOrder: false,
    alreadyPending: pending,
    remindedRecently: reminded,
    isPriceQuestion: true,
  })
  if (reason) {
    bump(summary, reason)
    return summary
  }
  const inserted = await db.insertFollowUp({
    account_id: order.account_id,
    conversation_id: order.conversation_id,
    contact_id: order.contact_id,
    service_name: order.service_name,
    trigger_message_id: null,
    // Due now: the next tick's processDueFollowUps sends it inside
    // the 24h window (or queues it outside the window, as usual).
    scheduled_for: new Date(now).toISOString(),
    kind: draft.kind,
    message_text: draft.messageText,
  })
  // null = lost the race to the partial unique index (another tick
  // scheduled first) — that row is the reminder; count as skipped.
  if (!inserted) {
    bump(summary, 'already_pending')
    return summary
  }
  if (draft.kind === 'abandoned_order') summary.abandonedScheduled += 1
  else summary.upsellScheduled += 1
  return summary
}

function mergeSalesSummaries(a: SalesScheduleSummary, b: SalesScheduleSummary): SalesScheduleSummary {
  const out = { ...a, skippedReasons: { ...a.skippedReasons } }
  out.abandonedScheduled += b.abandonedScheduled
  out.upsellScheduled += b.upsellScheduled
  out.skipped += b.skipped
  for (const [k, v] of Object.entries(b.skippedReasons)) {
    const key = k as SkipReason
    out.skippedReasons[key] = (out.skippedReasons[key] ?? 0) + (v ?? 0)
  }
  return out
}

/**
 * Cron-tick scheduler for sales follow-ups. `entries` is the store
 * price list (from `getStorePrices` — live list, verified
 * fallback); it supplies the upsell suggestion + its real price.
 * Never throws for missing orders data — the adapter returns [].
 */
export async function scheduleSalesFollowUps(
  db: FollowUpsDb,
  entries: StorePriceEntry[],
  now: number = Date.now(),
): Promise<SalesScheduleSummary> {
  const summary = emptySummary()
  const abandonedCutoff = new Date(now - ABANDONED_REMIND_AFTER_MS).toISOString()
  const deliveredSince = new Date(now - UPSELL_LOOKBACK_MS).toISOString()
  const [abandoned, delivered] = await Promise.all([
    db.listAbandonedOrders(abandonedCutoff, RUN_BUDGET),
    db.listRecentlyDelivered(deliveredSince, RUN_BUDGET),
  ])

  // Orders are independent — schedule them concurrently (bounded)
  // instead of one at a time; each needs several sequential DB
  // round trips, and a big orders list serially is the same 30s
  // budget problem the runner phases had.
  const abandonedPartials = await mapWithConcurrency(abandoned, RUN_CONCURRENCY, async (order) => {
    if (!shouldRemindAbandoned(order, now)) return emptySummary()
    return scheduleOne(
      db,
      order,
      {
        kind: 'abandoned_order',
        messageText: buildAbandonedText(order.service_name, order.total_rs),
      },
      now,
    )
  })

  const deliveredPartials = await mapWithConcurrency(delivered, RUN_CONCURRENCY, async (order) => {
    if (!shouldQueueUpsell(order, now)) return emptySummary()
    const suggestion = pickUpsellSuggestion(order.service_name, entries)
    if (!suggestion) {
      const skipped = emptySummary()
      bump(skipped, 'no_upsell_suggestion')
      return skipped
    }
    return scheduleOne(
      db,
      order,
      {
        kind: 'upsell_after_delivery',
        messageText: buildUpsellText(order.service_name, suggestion.name, suggestion.priceRs),
      },
      now,
    )
  })

  return [...abandonedPartials, ...deliveredPartials].reduce(mergeSalesSummaries, summary)
}
