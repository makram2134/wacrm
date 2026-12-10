/**
 * Website-order recording (WEBSITE ORDER AI CATCH AND REPLY).
 *
 * ONE job: turn a parsed website order (see
 * `../ai/website-order.ts`, `parseWebsiteOrder`) into exactly one
 * `orders` row at status `order_placed` — no payment is attached,
 * no payment is confirmed, and no proof is claimed. The caller
 * (the dispatcher hook) owns the reply; this module only records.
 *
 * Inserted columns (mirroring the Part 3 order_placed insert in
 * `create-from-payment.ts`): account_id, user_id, contact_id,
 * conversation_id, service_name, service_category, quantity,
 * unit_price_rs, total_rs, status 'order_placed', discount_rs 0,
 * discount_reason / promo_code / bundle_id null, needs_review
 * false, review_reason null. `payment_proof_message_id` and
 * `payment_proof_at` are deliberately NOT set: a website order
 * has no payment proof, and `payment_done` is never entered here
 * (see `transitions.ts` — that move needs a proof or an explicit
 * confirm).
 *
 * `service_category` comes from the verified store price list via
 * the existing `findVerifiedService` categorisation
 * (`./pricing.ts`) — but only when the caller passes
 * `opts.priceEntries`. The module never fetches the list itself
 * and never guesses a category: without entries the column is
 * null, which the existing insert path allows.
 *
 * --- Idempotency (the hard requirement) ------------------------
 *
 * Dedupe key: `inboundMessageId` — the Meta message id (wamid),
 * i.e. `messages.message_id`. That is the value Meta repeats on a
 * retry, and the value the webhook already passes around as
 * `messageId` in `runInboundDispatch`.
 *
 * Mechanism (ONE mechanism — an `audit_log` marker written by
 * this module, same table / append-only convention as the
 * dispatch-attempt marker in `../ai/dispatch-marker.ts`):
 *
 *   - After a successful insert, write one row:
 *       action = 'website_order_recorded'
 *       entity_type = 'order'
 *       entity_id = <the new order's UUID>
 *       details = { meta_message_id, conversation_id, order_id,
 *                   service_name, total_rs }
 *   - Before inserting, read that marker back for this wamid
 *     (`.eq('details->>meta_message_id', inboundMessageId)`).
 *     When it exists, return its `order_id` with `created: false`
 *     and insert nothing.
 *
 * Why this, and what was considered and rejected:
 *
 *   - `orders.payment_proof_message_id`: unusable AND wrong.
 *     It is a UUID FK to `messages.id` — a wamid is TEXT and
 *     cannot be stored there — and it means "payment proof",
 *     which a website order does not have. Misusing it would
 *     also make a later real payment proof look already-attached.
 *   - The dispatch-attempt marker (`ai_dispatch_attempt`): it
 *     proves a dispatch was attempted, but it carries no
 *     `order_id`, so reading it back cannot return the existing
 *     order — it cannot serve as the dedupe record.
 *   - A content lookup (`conversation_id + service_name +
 *     total_rs + recent window`): it cannot tell a Meta retry
 *     from a genuine second order of the same service in the
 *     same conversation — and a different message with the same
 *     service MUST create a second order. Rejected.
 *   - No new column / unique constraint: that needs a migration,
 *     and none is applied here. The schema as it stands offers no
 *     per-message slot on `orders`.
 *
 * Limits, stated honestly:
 *
 *   - Check-then-insert: two concurrent calls for the SAME
 *     message can both pass the lookup and insert twice — there
 *     is no unique constraint to stop them. In practice the
 *     webhook's idempotent message insert plus its duplicate
 *     retry gate (a retry is ignored, or re-processed only after
 *     the first dispatch's marker goes stale) means a true
 *     concurrent double-dispatch does not normally happen; the
 *     lookup runs immediately before the insert to shrink the
 *     window as far as the schema allows.
 *   - The marker write is best-effort (logged, never throws):
 *     the order is already committed, so throwing would
 *     misreport a success as a failure — and a hook retry after
 *     such a throw would then duplicate the order, because the
 *     marker is what the retry reads. If the marker write ever
 *     fails, a retry of the same message can duplicate; the
 *     console error is the signal to investigate, not a silent
 *     success — the returned `{ orderId, created: true }` is
 *     truthful about the order that exists.
 *
 * Fail-open: a lookup or insert DB error throws to the caller
 * (the dispatcher hook decides the fallback) — never swallowed
 * into a fake success, never a process crash. The only swallowed
 * error is the post-commit marker write, for the reason above.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { WebsiteOrder } from '@/lib/ai/website-order'
import { findVerifiedService } from './pricing'
import { isMissingColumnError } from '../sales/db'
import type { StorePriceEntry } from '../store-prices'

/** Marker action / entity type — do not change (read back below). */
export const WEBSITE_ORDER_RECORDED_ACTION = 'website_order_recorded'
export const WEBSITE_ORDER_RECORDED_ENTITY_TYPE = 'order'

export interface RecordWebsiteOrderArgs {
  accountId: string
  userId: string
  contactId: string
  conversationId: string
  /**
   * Meta message id (wamid) of the inbound website-order message,
   * i.e. `messages.message_id` — the value a Meta retry repeats.
   * Must be non-empty: without it there is nothing to dedupe on.
   */
  inboundMessageId: string
  /** Parsed website order (`parseWebsiteOrder` output). */
  order: WebsiteOrder
}

export interface RecordWebsiteOrderOptions {
  /**
   * Verified store price entries (test seam / caller-supplied).
   * When given, `service_category` is derived from the matching
   * entry via `findVerifiedService`; otherwise it stays null.
   * Never fetched here, never guessed.
   */
  priceEntries?: StorePriceEntry[]
}

export interface RecordWebsiteOrderResult {
  orderId: string
  /** True when a new order row was inserted. */
  created: boolean
}

const ORDER_SELECT = 'id'

function rowToId(row: Record<string, unknown>): string {
  return String((row as { id: string }).id)
}

/**
 * Record one website order. Returns the existing order with
 * `created: false` when this message was already recorded.
 * Throws on any lookup / insert DB failure.
 */
export async function recordWebsiteOrder(
  db: SupabaseClient,
  args: RecordWebsiteOrderArgs,
  opts: RecordWebsiteOrderOptions = {},
): Promise<RecordWebsiteOrderResult> {
  const { accountId, userId, contactId, conversationId, inboundMessageId, order } =
    args
  if (!inboundMessageId.trim()) {
    throw new Error('inboundMessageId is required')
  }

  // --- 1. Idempotency: has this exact message been recorded? ----
  const { data: marker, error: markerError } = await db
    .from('audit_log')
    .select('details')
    .eq('account_id', accountId)
    .eq('action', WEBSITE_ORDER_RECORDED_ACTION)
    .eq('details->>meta_message_id', inboundMessageId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (markerError) throw markerError
  const markerOrderId = (
    marker as { details?: { order_id?: unknown } } | null
  )?.details?.order_id
  if (typeof markerOrderId === 'string' && markerOrderId) {
    return { orderId: markerOrderId, created: false }
  }

  // --- 2. Category: existing categorisation only, else null. -----
  const serviceCategory = opts.priceEntries
    ? (findVerifiedService(opts.priceEntries, order.service)?.category ??
      null)
    : null

  // --- 3. Insert — status order_placed, no proof, no payment. ---
  const insertPayload: Record<string, unknown> = {
    account_id: accountId,
    user_id: userId,
    contact_id: contactId,
    conversation_id: conversationId,
    service_name: order.service,
    service_category: serviceCategory,
    quantity: order.quantity,
    unit_price_rs: order.rateRs,
    total_rs: order.totalRs,
    status: 'order_placed',
    discount_rs: 0,
    discount_reason: null,
    promo_code: null,
    bundle_id: null,
    needs_review: false,
    review_reason: null,
  }
  let { data: orderRow, error: insertError } = await db
    .from('orders')
    .insert(insertPayload)
    .select(ORDER_SELECT)
    .single()
  // Pre-074 / pre-082 database: the discount / review columns do
  // not exist yet. Retry without them (same pattern as the
  // payment-order routes); the order itself is still correct.
  if (insertError && isMissingColumnError(insertError)) {
    const legacyPayload = { ...insertPayload }
    delete legacyPayload.discount_rs
    delete legacyPayload.discount_reason
    delete legacyPayload.promo_code
    delete legacyPayload.bundle_id
    delete legacyPayload.needs_review
    delete legacyPayload.review_reason
    const retry = await db
      .from('orders')
      .insert(legacyPayload)
      .select(ORDER_SELECT)
      .single()
    orderRow = retry.data
    insertError = retry.error
  }
  if (insertError || !orderRow) {
    throw insertError ?? new Error('failed to create website order')
  }
  const orderId = rowToId(orderRow as Record<string, unknown>)

  // --- 4. Dedupe marker (best-effort — see header). -------------
  try {
    const { error: logError } = await db.from('audit_log').insert({
      account_id: accountId,
      actor_id: null,
      action: WEBSITE_ORDER_RECORDED_ACTION,
      entity_type: WEBSITE_ORDER_RECORDED_ENTITY_TYPE,
      entity_id: orderId,
      details: {
        meta_message_id: inboundMessageId,
        conversation_id: conversationId,
        order_id: orderId,
        service_name: order.service,
        total_rs: order.totalRs,
      },
    })
    if (logError) {
      console.error(
        '[website-order] marker insert failed (order kept, retry may duplicate):',
        logError.message,
      )
    }
  } catch (err) {
    console.error(
      '[website-order] marker insert failed (order kept, retry may duplicate):',
      err instanceof Error ? err.message : err,
    )
  }

  return { orderId, created: true }
}
