/**
 * Payment-image classifier (Phase 2, feature 2) — pure.
 *
 * Decides what an inbound image IS for the payment_proofs row:
 *
 * - vision says payment + there is an open order → 'payment_proof'
 * - vision says not payment → 'other'
 * - vision unavailable (null) → 'unknown'
 *
 * When vision says the image IS a payment screenshot but there is no
 * open order to attach it to, the verdict is 'unknown', not
 * 'payment_proof': 'payment_proof' means "proof for an order", and
 * with no order there is nothing to prove. The existing banner
 * behaviour is untouched: image + open order is still recorded as
 * proof by the orders hook (`../orders/webhook.ts`
 * `handleOrderPaymentProof`) regardless of what this returns.
 */

export type PaymentClassification = 'payment_proof' | 'other' | 'unknown';

export function classifyImage(args: {
  /** What vision said, or null when vision did not run / failed. */
  visionIsPayment: boolean | null;
  /** Whether the conversation has an open order. */
  hasOpenOrder: boolean;
}): PaymentClassification {
  if (args.visionIsPayment === null) return 'unknown';
  if (args.visionIsPayment && args.hasOpenOrder) return 'payment_proof';
  if (args.visionIsPayment && !args.hasOpenOrder) return 'unknown';
  return 'other';
}
