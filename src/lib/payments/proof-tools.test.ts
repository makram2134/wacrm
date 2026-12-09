import { describe, it, expect } from 'vitest';
import { isUnclaimedPaymentProof } from '../orders/create-from-payment';
import {
  collectPaymentToolsMessageIds,
  isPaymentProofBannerOrder,
  isToolsLinkedOrder,
} from './proof-tools';

// Gate fix, 2026-12-09: the payment-screenshot tools (Summarize
// panel + blurred download) must appear on a receipt linked to a
// PAID order, not only on open order_placed orders and unclaimed
// proofs. Regression case throughout: the Dental Clinic JazzCash
// receipt (message 2828e975), whose proof row is classification
// "unknown" and whose order 4ad51ec3 is payment_done.

function order(
  status: 'order_placed' | 'payment_done' | 'delivered' | 'cancelled',
  paymentProofMessageId: string | null,
) {
  return { status, payment_proof_message_id: paymentProofMessageId };
}

describe('isToolsLinkedOrder', () => {
  it('a payment_done order linked to a receipt qualifies', () => {
    expect(isToolsLinkedOrder(order('payment_done', 'msg-receipt'))).toBe(
      true,
    );
  });

  it('a delivered order linked to a receipt qualifies', () => {
    expect(isToolsLinkedOrder(order('delivered', 'msg-receipt'))).toBe(true);
  });

  it('an order_placed order linked to a receipt qualifies', () => {
    expect(isToolsLinkedOrder(order('order_placed', 'msg-receipt'))).toBe(
      true,
    );
  });

  it('a cancelled order never qualifies, even when linked', () => {
    expect(isToolsLinkedOrder(order('cancelled', 'msg-receipt'))).toBe(false);
  });

  it('an order with no linked proof message never qualifies', () => {
    expect(isToolsLinkedOrder(order('payment_done', null))).toBe(false);
    expect(isToolsLinkedOrder(order('payment_done', ''))).toBe(false);
  });
});

describe('isPaymentProofBannerOrder', () => {
  it('an order_placed order linked to a receipt shows the banner', () => {
    expect(isPaymentProofBannerOrder(order('order_placed', 'msg-receipt'))).toBe(
      true,
    );
  });

  it('a payment_done order linked to a receipt does NOT show the banner', () => {
    expect(isPaymentProofBannerOrder(order('payment_done', 'msg-receipt'))).toBe(
      false,
    );
  });

  it('a delivered order linked to a receipt does NOT show the banner', () => {
    expect(isPaymentProofBannerOrder(order('delivered', 'msg-receipt'))).toBe(
      false,
    );
  });

  it('a cancelled order never shows the banner', () => {
    expect(isPaymentProofBannerOrder(order('cancelled', 'msg-receipt'))).toBe(
      false,
    );
  });

  it('an order_placed order with no linked proof message shows no banner', () => {
    expect(isPaymentProofBannerOrder(order('order_placed', null))).toBe(false);
  });
});

describe('collectPaymentToolsMessageIds', () => {
  const proofOrders = new Set(['msg-open']);
  const unclaimedProofs = new Set(['msg-unclaimed']);
  const linkedOrders = new Set(['msg-paid', 'msg-delivered']);

  it('a message in any one source gets the tools', () => {
    const ids = collectPaymentToolsMessageIds(
      proofOrders,
      unclaimedProofs,
      linkedOrders,
    );
    expect(ids.has('msg-open')).toBe(true);
    expect(ids.has('msg-unclaimed')).toBe(true);
    expect(ids.has('msg-paid')).toBe(true);
    expect(ids.has('msg-delivered')).toBe(true);
  });

  it('the Dental Clinic regression: a payment_done-linked receipt gets the tools but not the banner', () => {
    const receipt = order('payment_done', 'msg-dental-receipt');
    expect(isToolsLinkedOrder(receipt)).toBe(true);
    expect(isPaymentProofBannerOrder(receipt)).toBe(false);
    const ids = collectPaymentToolsMessageIds(
      new Set<string>(),
      new Set<string>(),
      new Set(['msg-dental-receipt']),
    );
    expect(ids.has('msg-dental-receipt')).toBe(true);
  });

  it('an "unknown"-classification proof with a linked order gets the tools', () => {
    // The proof row itself is classification "unknown" (vision said
    // payment); the linked payment_done order puts its message in
    // the linked set, so the union contains it.
    expect(
      isUnclaimedPaymentProof({
        classification: 'unknown',
        vision_status: 'done',
        order_id: 'order-4ad51ec3',
      }),
    ).toBe(false); // claimed, so not "unclaimed" — the order leg covers it
    const ids = collectPaymentToolsMessageIds(
      new Set<string>(),
      new Set<string>(),
      new Set(['msg-unknown-proof']),
    );
    expect(ids.has('msg-unknown-proof')).toBe(true);
  });

  it('an unclaimed "unknown" proof still gets the tools (regression)', () => {
    expect(
      isUnclaimedPaymentProof({
        classification: 'unknown',
        vision_status: 'done',
        order_id: null,
      }),
    ).toBe(true);
    const ids = collectPaymentToolsMessageIds(
      new Set<string>(),
      new Set(['msg-unclaimed-unknown']),
      new Set<string>(),
    );
    expect(ids.has('msg-unclaimed-unknown')).toBe(true);
  });

  it('a non-payment image ("other" classification, no proof/order) gets neither', () => {
    // Vision "other" is never claimable, so it can never enter the
    // unclaimed set; with no linked order it enters no set at all.
    expect(
      isUnclaimedPaymentProof({
        classification: 'other',
        vision_status: 'done',
        order_id: null,
      }),
    ).toBe(false);
    const ids = collectPaymentToolsMessageIds(
      proofOrders,
      unclaimedProofs,
      linkedOrders,
    );
    expect(ids.has('msg-just-a-photo')).toBe(false);
  });

  it('the union dedupes a message present in more than one source', () => {
    const ids = collectPaymentToolsMessageIds(
      new Set(['msg-both']),
      new Set(['msg-both']),
      new Set(['msg-both']),
    );
    expect(ids.size).toBe(1);
    expect(ids.has('msg-both')).toBe(true);
  });
});
