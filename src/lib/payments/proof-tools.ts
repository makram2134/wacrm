import type { OrderStatus } from '@/lib/orders/types';

/**
 * Payment-screenshot tools gating (gate fix, 2026-12-09).
 *
 * The DealDescriptionPanel (Summarize button + blurred download) and
 * the blurred download on the bubble / in the image viewer must appear
 * on a payment-proof image whenever EITHER:
 *
 *   (a) a payment_proofs row exists for the message with a
 *       payment classification ('unknown' or 'payment_proof' —
 *       see `isUnclaimedPaymentProof` in
 *       `../orders/create-from-payment`, which is the only
 *       proof-row source the thread loads), whether or not an
 *       order is linked; OR
 *   (b) an order in any non-cancelled status is linked to the
 *       message via `payment_proof_message_id`.
 *
 * Before this fix the thread only loaded order_placed orders and
 * unclaimed proofs, so a receipt whose order was already
 * payment_done (e.g. the Dental Clinic JazzCash receipt, order
 * 4ad51ec3) qualified for neither and showed no tools at all —
 * no Summarize button, plain unblurred download. The banner and
 * the "Payment Received" label keep their own narrower gates and
 * are NOT widened by anything here.
 *
 * Pure functions, so the rules are unit-tested in
 * `proof-tools.test.ts` instead of living inline in the thread.
 */

type ProofLinkedOrder = {
  status: OrderStatus;
  payment_proof_message_id: string | null;
};

/**
 * Leg (b): an order counts for the tools when it is linked to a
 * payment-proof image and is not cancelled. A cancelled order's
 * receipt is moot — its proof row, if any, still qualifies via
 * leg (a) when it is unclaimed.
 */
export function isToolsLinkedOrder(order: ProofLinkedOrder): boolean {
  return (
    order.status !== 'cancelled' &&
    typeof order.payment_proof_message_id === 'string' &&
    order.payment_proof_message_id.length > 0
  );
}

/**
 * The PaymentProofBanner's scope — UNCHANGED by the gate fix:
 * only an open order_placed order shows the banner (order info +
 * resolve actions). A payment_done or delivered order's receipt
 * must never suddenly show it. The thread's banner fetch still
 * queries `status=order_placed`; this predicate re-checks the
 * status at the render site so a future widening of that fetch
 * cannot leak a paid order into the banner.
 */
export function isPaymentProofBannerOrder(order: ProofLinkedOrder): boolean {
  return (
    order.status === 'order_placed' &&
    typeof order.payment_proof_message_id === 'string' &&
    order.payment_proof_message_id.length > 0
  );
}

/**
 * The tools message ids: the union of the message ids from every
 * qualifying source — proof orders (order_placed), unclaimed
 * proofs, and linked orders in any non-cancelled status. A
 * message in ANY source gets the panel + blurred download; a
 * message in none gets neither.
 */
export function collectPaymentToolsMessageIds(
  ...sources: ReadonlyArray<Iterable<string>>
): Set<string> {
  const ids = new Set<string>();
  for (const source of sources) {
    for (const id of source) ids.add(id);
  }
  return ids;
}
