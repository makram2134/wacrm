/**
 * Shared payment-confirm order creation (Part 4 — Order Runner).
 *
 * THE one function that turns a confirmed payment into an order.
 * The payment-confirm flow (Part 3) and the Order Runner agent
 * both call this — never a second copy, never a direct `orders`
 * insert from a call site.
 *
 * Rules, all enforced here:
 *   - Payment must be explicitly confirmed (`paymentVerified`).
 *     Gemini vision output NEVER auto-confirms a payment: vision
 *     only reads what is on the screenshot, and a screenshot can
 *     be edited. The caller confirms after checking the proof
 *     (or an agent confirms explicitly).
 *   - The image must actually look like a payment screenshot
 *     (`vision.is_payment_screenshot`).
 *   - When vision read an amount, it must equal the order total —
 *     a mismatch means the payment is for something else, or the
 *     read is wrong; the agent re-checks instead of us guessing.
 *   - Prices come ONLY from the verified store list
 *     (`resolveOrderPricing` + `getStorePrices`) — never from the
 *     client, never invented. Totals are computed server-side.
 *   - No duplicate open order: if the contact already has an open
 *     order for the same service, that order is run to
 *     `payment_done` instead (the common path — the order was
 *     placed first, the payment came second). An order already at
 *     `payment_done` is returned as-is (idempotent re-run).
 *   - A payment-confirmed order is created directly at
 *     `payment_done`, with the payment-proof message attached.
 *
 * Side effects (deal mirror + `order.created` ops webhook) match
 * the manual-order route and are best-effort — a failure there
 * never rolls back the order. Tests pass `sideEffects: false`.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { getStorePrices, type StorePriceEntry } from '../store-prices'
import { resolveOrderPricing } from './pricing'
import { canTransition } from './transitions'
import type { Order } from './types'
import type { PaymentVisionResult } from '../payments/vision'
import {
  createSupabaseDealMirrorStore,
  mirrorOrderToDeal,
} from './deal-mirror'
import { emitOpsEvent } from '../ops/outbound-events'
import { isMissingColumnError } from '../sales/db'

// --- Part 3 imports (owner-confirmed order creation) ---------------
// Additive only: Worker 2's Part 3 entry point lives at the end of
// this module and does not touch the Part 4 function above.
import { findVerifiedService } from './pricing'
import {
  extractPaymentOrderDeterministic,
  type ExtractedPaymentOrder,
} from '../ai/payment-order-extraction'
import type { PaymentProof } from '../payments/proofs-store'
import type { ChatMessage } from '../ai/types'

export interface CreateOrderFromPaymentInput {
  accountId: string
  /** Acting user (the agent/owner who confirmed); null when unknown. */
  userId: string | null
  contactId: string
  conversationId?: string | null
  /** Exact verified service name (must match a store-price entry). */
  serviceName: string
  quantity?: number
  /** Unit price in Rs. Must be a verified tier for the service. */
  unitPriceRs?: number
  /** WhatsApp message id of the payment screenshot. Required: no proof, no order. */
  paymentProofMessageId: string
  paymentProofAt?: string | null
  /** Gemini vision read of the payment screenshot. */
  vision: PaymentVisionResult
  /**
   * Explicit confirmation that the payment is real — set by the
   * caller after checking the proof (agent confirm). Vision output
   * alone never sets this. Required: false means no order.
   */
  paymentVerified: boolean
}

export interface CreateOrderFromPaymentOptions {
  /** Test seam: verified price entries (skips the store fetch). */
  priceEntries?: StorePriceEntry[]
  /** Set false in tests to skip the deal mirror + ops webhook. */
  sideEffects?: boolean
}

export type CreateOrderFromPaymentResult =
  | {
      ok: true
      order: Order
      /** True when a new order row was inserted. */
      created: boolean
      /** True when an existing order_placed order was run to payment_done. */
      transitioned: boolean
    }
  | {
      ok: false
      /** Machine-readable reason (see the module docs). */
      error: string
      /** The open order that already covers this service, if any. */
      existingOrderId?: string
    }

const ORDER_SELECT = '*, contact:contacts(id, name, phone)'

function rowToOrder(row: Record<string, unknown>): Order {
  return row as unknown as Order
}

/**
 * Create (or complete) the order for a confirmed payment.
 * Never throws for a validation failure — those come back as
 * `{ ok: false, error }`. A database failure throws, like the
 * manual-order route.
 */
export async function createOrderFromPayment(
  db: SupabaseClient,
  input: CreateOrderFromPaymentInput,
  opts: CreateOrderFromPaymentOptions = {},
): Promise<CreateOrderFromPaymentResult> {
  const {
    accountId,
    userId,
    contactId,
    serviceName,
    paymentProofMessageId,
    vision,
    paymentVerified,
  } = input

  // --- 1. Payment must be confirmed, and the image must be a payment screenshot.
  if (!paymentVerified) {
    return { ok: false, error: 'payment_not_verified' }
  }
  if (!vision.is_payment_screenshot) {
    return { ok: false, error: 'not_a_payment_screenshot' }
  }
  if (!paymentProofMessageId.trim()) {
    return { ok: false, error: 'payment_proof_required' }
  }

  // --- 2. Contact (and conversation, when given) must belong to this account.
  const { data: contact, error: contactError } = await db
    .from('contacts')
    .select('id')
    .eq('id', contactId)
    .eq('account_id', accountId)
    .maybeSingle()
  if (contactError || !contact) {
    return { ok: false, error: 'contact_not_found' }
  }
  if (input.conversationId) {
    const { data: conversation, error: convError } = await db
      .from('conversations')
      .select('id')
      .eq('id', input.conversationId)
      .eq('account_id', accountId)
      .maybeSingle()
    if (convError || !conversation) {
      return { ok: false, error: 'conversation_not_found' }
    }
  }

  // --- 3. Pricing — verified store list only, never invented.
  const entries = opts.priceEntries ?? (await getStorePrices())
  const resolved = resolveOrderPricing(entries, {
    service_name: serviceName,
    quantity: input.quantity,
    unit_price_rs: input.unitPriceRs,
  })
  if ('error' in resolved) {
    return { ok: false, error: resolved.error }
  }

  // --- 4. When vision read an amount, it must equal the order total.
  if (
    vision.amount_rs !== null &&
    vision.amount_rs !== resolved.totalRs
  ) {
    return { ok: false, error: 'payment_amount_mismatch' }
  }

  // --- 5. No duplicate open order: run the existing one to payment_done.
  const { data: openRow, error: openError } = await db
    .from('orders')
    .select('id, status, service_name, total_rs')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .eq('service_name', resolved.serviceName)
    .in('status', ['order_placed', 'payment_done'])
    .limit(1)
    .maybeSingle()
  if (openError) throw openError
  if (openRow) {
    const existing = rowToOrder(openRow as Record<string, unknown>)
    if (existing.status === 'payment_done') {
      // Already paid for — idempotent re-run, return it as-is.
      return {
        ok: true,
        order: existing,
        created: false,
        transitioned: false,
      }
    }
    const check = canTransition('order_placed', 'payment_done', {
      hasPaymentProof: true,
      explicitConfirm: true,
    })
    if (!check.ok) {
      return {
        ok: false,
        error: check.reason ?? 'invalid_transition',
        existingOrderId: existing.id,
      }
    }
    const { data: updated, error: updateError } = await db
      .from('orders')
      .update({
        status: 'payment_done',
        payment_proof_message_id: paymentProofMessageId,
        payment_proof_at: input.paymentProofAt ?? new Date().toISOString(),
      })
      .eq('id', existing.id)
      .eq('account_id', accountId)
      .select(ORDER_SELECT)
      .single()
    if (updateError || !updated) {
      throw updateError ?? new Error('failed to mark order payment_done')
    }
    const order = rowToOrder(updated as Record<string, unknown>)
    await runSideEffects(db, { accountId, userId, order }, opts)
    return { ok: true, order, created: false, transitioned: true }
  }

  // --- 6. New order, created directly at payment_done.
  const insertPayload: Record<string, unknown> = {
    account_id: accountId,
    user_id: userId,
    contact_id: contactId,
    conversation_id: input.conversationId ?? null,
    service_name: resolved.serviceName,
    service_category: resolved.serviceCategory,
    quantity: resolved.quantity,
    unit_price_rs: resolved.unitPriceRs,
    total_rs: resolved.totalRs,
    status: 'payment_done',
    discount_rs: 0,
    discount_reason: null,
    promo_code: null,
    bundle_id: null,
    payment_proof_message_id: paymentProofMessageId,
    payment_proof_at: input.paymentProofAt ?? new Date().toISOString(),
  }
  let { data: orderRow, error: insertError } = await db
    .from('orders')
    .insert(insertPayload)
    .select(ORDER_SELECT)
    .single()
  // Pre-074 database: the discount columns do not exist yet.
  // Retry without them (same pattern as the manual-order route);
  // the order itself is still priced correctly.
  if (insertError && isMissingColumnError(insertError)) {
    const legacyPayload = { ...insertPayload }
    delete legacyPayload.discount_rs
    delete legacyPayload.discount_reason
    delete legacyPayload.promo_code
    delete legacyPayload.bundle_id
    const retry = await db
      .from('orders')
      .insert(legacyPayload)
      .select(ORDER_SELECT)
      .single()
    orderRow = retry.data
    insertError = retry.error
  }
  if (insertError || !orderRow) {
    throw insertError ?? new Error('failed to create order')
  }
  const order = rowToOrder(orderRow as Record<string, unknown>)
  await runSideEffects(db, { accountId, userId, order }, opts)
  return { ok: true, order, created: true, transitioned: false }
}

/** Deal mirror + ops webhook, best-effort — never blocks the order. */
async function runSideEffects(
  db: SupabaseClient,
  args: { accountId: string; userId: string | null; order: Order },
  opts: CreateOrderFromPaymentOptions,
): Promise<void> {
  if (opts.sideEffects === false) return
  const { accountId, userId, order } = args
  try {
    await mirrorOrderToDeal(createSupabaseDealMirrorStore(db), {
      accountId,
      userId: userId ?? '',
      order,
    })
  } catch (err) {
    console.error(
      '[create-from-payment] deal mirror failed (order kept):',
      err,
    )
  }
  try {
    await emitOpsEvent(db, accountId, 'order.created', {
      order_id: order.id,
      contact_id: order.contact_id,
      service_name: order.service_name,
      quantity: order.quantity,
      total_rs: order.total_rs,
      status: 'payment_done',
    })
  } catch (err) {
    console.error(
      '[create-from-payment] ops webhook emit failed (order kept):',
      err,
    )
  }
}

// =================================================================
// Part 3 — Owner-confirmed order creation (Worker 2)
// =================================================================
//
// A different trigger from Part 4, so a different entry point in
// this same shared module (never a second copy of order creation):
//
//   - Part 4: the payment itself is confirmed (`paymentVerified`)
//     and the order is created directly at `payment_done`.
//   - Part 3: the OWNER clicks "Send to AI to confirm this order"
//     on a payment screenshot in the inbox. The click confirms
//     the ORDER, not the payment. The order is created exactly
//     like New Order in /orders — status `order_placed`, the
//     screenshot attached as proof — and payment stays
//     unconfirmed until the owner confirms it through the
//     existing banner flow. Creating at `payment_done` here would
//     auto-confirm a payment nobody verified.
//
// THE ONLY code path that turns a payment screenshot into an
// order from the inbox. It runs ONLY on the owner's click — the
// webhook's payment-image analysis (`../payments/webhook.ts`)
// never imports this module and never creates an order, so a
// screenshot arriving in chat creates nothing on its own.
//
// Flow:
//  1. Idempotency: a proof already linked to an order returns
//     that order (`already_created`) — a second click, or a
//     retry after a partial failure, never duplicates the order.
//     An open order for the same service + contact (e.g. created
//     manually after the screenshot arrived) gets the screenshot
//     attached as its proof instead of a duplicate order — the
//     same no-duplicate rule POST /api/orders enforces. The
//     existing order is NOT moved to `payment_done` here.
//  2. The deal (service, quantity, unit price) comes from the AI
//     extraction when available, else the deterministic chat
//     matcher, and is re-validated against the verified store
//     price list only (`resolvePaymentDeal`). Nothing is ever
//     invented: an unknown service, an unverified price, or a
//     screenshot amount that does not match the verified total
//     creates the order as needs-review (`needs_review`), with a
//     human-readable reason — the owner fixes it in /orders.
//  3. Side effects (deal mirror + `order.created` ops webhook)
//     live in the caller (the confirm-order route), like POST
//     /api/orders does them. A needs-review order is NOT
//     mirrored into the Sales Pipeline (a placeholder-service
//     deal would be noise); it still emits `order.created` so
//     ops sees it.

/** Machine-readable reason an order needs review. */
export type PaymentOrderReviewCode =
  | 'unknown_service'
  | 'amount_mismatch'
  | 'unit_price_required'
  | 'invalid_quantity';

export type PaymentOrderOutcome =
  | 'created'
  | 'needs_review'
  | 'already_created';

export interface PaymentOrderResult {
  outcome: PaymentOrderOutcome;
  order: Order;
  /** Machine-readable review reason (null for clean orders). */
  reviewCode: PaymentOrderReviewCode | null;
  /** Human-readable review detail, also stored on the order. */
  reviewDetail: string | null;
  /** Where the deal came from ('ai', 'chat', or null when unknown). */
  dealSource: 'ai' | 'chat' | null;
}

/** The order row the Part 3 service inserts (totals pre-computed). */
export interface PaymentOrderInsert {
  accountId: string;
  userId: string | null;
  contactId: string;
  conversationId: string;
  serviceName: string;
  serviceCategory: string | null;
  quantity: number;
  unitPriceRs: number;
  totalRs: number;
  needsReview: boolean;
  /** Human-readable review detail, stored in orders.review_reason. */
  reviewReason: string | null;
  paymentProofMessageId: string;
}

/** Storage the Part 3 service needs — injectable for tests. */
export interface PaymentOrderStore {
  /** An order whose payment proof is this message, if any. */
  findOrderByProofMessageId(messageId: string): Promise<Order | null>;
  /** An open (order_placed/payment_done) order for this contact + service. */
  findOpenOrderForService(
    contactId: string,
    serviceName: string,
  ): Promise<Order | null>;
  insertOrder(input: PaymentOrderInsert): Promise<Order>;
  /** Attach the screenshot as the order's proof (only when unset). */
  attachProofToOrder(orderId: string, messageId: string): Promise<void>;
  /** Point the proof row at its order (idempotency marker). */
  linkProofToOrder(messageId: string, orderId: string): Promise<void>;
}

const PART3_ORDER_SELECT = '*, contact:contacts(id, name, phone)';

/**
 * Supabase adapter for the Part 3 store. `supabase` is the
 * RLS-scoped client from `requireRole` (same pattern as POST
 * /api/orders). The needs_review/review_reason insert retries
 * without those columns on a pre-migration database — the order
 * is still created (with the placeholder service name signalling
 * review) instead of failing outright.
 */
export function createSupabasePaymentOrderStore(
  db: SupabaseClient,
  accountId: string,
): PaymentOrderStore {
  return {
    async findOrderByProofMessageId(messageId) {
      const { data, error } = await db
        .from('orders')
        .select(PART3_ORDER_SELECT)
        .eq('account_id', accountId)
        .eq('payment_proof_message_id', messageId)
        .maybeSingle();
      if (error || !data) return null;
      return data as Order;
    },

    async findOpenOrderForService(contactId, serviceName) {
      const { data, error } = await db
        .from('orders')
        .select(PART3_ORDER_SELECT)
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .eq('service_name', serviceName)
        .in('status', ['order_placed', 'payment_done'])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error || !data) return null;
      return data as Order;
    },

    async insertOrder(input) {
      const payload: Record<string, unknown> = {
        account_id: input.accountId,
        user_id: input.userId,
        contact_id: input.contactId,
        conversation_id: input.conversationId,
        service_name: input.serviceName,
        service_category: input.serviceCategory,
        quantity: input.quantity,
        unit_price_rs: input.unitPriceRs,
        total_rs: input.totalRs,
        status: 'order_placed',
        discount_rs: 0,
        discount_reason: null,
        promo_code: null,
        bundle_id: null,
        payment_proof_message_id: input.paymentProofMessageId,
        payment_proof_at: new Date().toISOString(),
        needs_review: input.needsReview,
        review_reason: input.reviewReason,
      };
      let { data, error } = await db
        .from('orders')
        .insert(payload)
        .select(PART3_ORDER_SELECT)
        .single();
      if (error && isMissingColumnError(error)) {
        // Pre-migration database: retry without the review columns.
        const legacyPayload = { ...payload };
        delete legacyPayload.needs_review;
        delete legacyPayload.review_reason;
        const retry = await db
          .from('orders')
          .insert(legacyPayload)
          .select(PART3_ORDER_SELECT)
          .single();
        data = retry.data;
        error = retry.error;
      }
      if (error || !data) {
        throw new Error(error?.message ?? 'failed to create order');
      }
      return data as Order;
    },

    async attachProofToOrder(orderId, messageId) {
      const { data: current, error: readError } = await db
        .from('orders')
        .select('payment_proof_message_id')
        .eq('id', orderId)
        .eq('account_id', accountId)
        .maybeSingle();
      if (readError || !current) return;
      if (
        (current as { payment_proof_message_id?: string | null })
          .payment_proof_message_id
      ) {
        return;
      }
      await db
        .from('orders')
        .update({
          payment_proof_message_id: messageId,
          payment_proof_at: new Date().toISOString(),
        })
        .eq('id', orderId)
        .eq('account_id', accountId);
    },

    async linkProofToOrder(messageId, orderId) {
      await db
        .from('payment_proofs')
        .update({ order_id: orderId })
        .eq('message_id', messageId)
        .eq('account_id', accountId);
    },
  };
}

/**
 * Whether a payment_proofs row is an unclaimed payment
 * screenshot: vision ran and said "payment", and no order is
 * linked yet. Derivable from the row alone — `classification`
 * is 'unknown' exactly when vision said payment but there was no
 * open order to attach it to (see `../payments/classifier.ts`),
 * and 'payment_proof' when vision said payment and an order
 * existed but the link was never recorded. Vision 'other' (not a
 * payment) and vision not done are never claimable here.
 */
export function isUnclaimedPaymentProof(proof: {
  classification: string;
  vision_status: string;
  order_id: string | null;
}): boolean {
  return (
    proof.order_id == null &&
    proof.vision_status === 'done' &&
    (proof.classification === 'unknown' ||
      proof.classification === 'payment_proof')
  );
}

/** Placeholder service name for an order whose deal is unknown. */
export const UNCONFIRMED_ORDER_SERVICE_NAME =
  'Unconfirmed order — review needed';

/** A resolved deal: verified pricing plus a review flag when it is not clean. */
export interface ResolvedPaymentDeal {
  /** Verified service name, or null when the chat names none. */
  serviceName: string | null;
  serviceCategory: string | null;
  quantity: number;
  unitPriceRs: number;
  totalRs: number;
  /** False when the deal could not be verified — needs review. */
  clean: boolean;
  reviewCode: PaymentOrderReviewCode | null;
  reviewDetail: string | null;
}

/**
 * Re-validate an extracted deal against the verified store price
 * list — the same rules POST /api/orders enforces
 * (`resolveOrderPricing`), plus the screenshot-amount cross-check.
 * Pure (exported for tests). Never invents: every failure path
 * still returns the best-effort verified values so the order can
 * be created as needs-review with something real on it.
 */
export function resolvePaymentDeal(args: {
  extracted: ExtractedPaymentOrder;
  priceEntries: StorePriceEntry[];
  amountRs: number | null;
}): ResolvedPaymentDeal {
  const { extracted, priceEntries, amountRs } = args;
  const entry = findVerifiedService(priceEntries, extracted.serviceName);
  if (!entry) {
    return {
      serviceName: null,
      serviceCategory: null,
      quantity: 1,
      unitPriceRs: 0,
      totalRs: 0,
      clean: false,
      reviewCode: 'unknown_service',
      reviewDetail: `The chat does not name a service from the verified store price list (closest match: "${extracted.serviceName}").`,
    };
  }

  const quantity = extracted.quantity;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999) {
    return {
      serviceName: entry.name,
      serviceCategory: entry.category,
      quantity: 1,
      unitPriceRs: entry.prices[0],
      totalRs: entry.prices[0],
      clean: false,
      reviewCode: 'invalid_quantity',
      reviewDetail: `The quantity for ${entry.name} could not be determined from the chat.`,
    };
  }

  // Resolve the unit price: stated price first (must be a verified
  // tier), then a single tier, then the tier the screenshot amount
  // matches. A multi-tier service with no stated price and no
  // amount to disambiguate cannot be priced — flag it.
  let unitPriceRs: number | null = null;
  if (extracted.unitPriceRs != null) {
    if (!entry.prices.includes(extracted.unitPriceRs)) {
      return {
        serviceName: entry.name,
        serviceCategory: entry.category,
        quantity,
        unitPriceRs: entry.prices[0],
        totalRs: entry.prices[0] * quantity,
        clean: false,
        reviewCode: 'amount_mismatch',
        reviewDetail:
          `The stated price Rs ${extracted.unitPriceRs} is not a verified price for ${entry.name} ` +
          `(verified: Rs ${entry.prices.join(' / Rs ')}).`,
      };
    }
    unitPriceRs = extracted.unitPriceRs;
  } else if (entry.prices.length === 1) {
    unitPriceRs = entry.prices[0];
  } else if (amountRs != null) {
    const candidates = entry.prices.filter(
      (p) => Math.abs(p * quantity - amountRs) <= 1,
    );
    if (candidates.length === 1) unitPriceRs = candidates[0];
  }
  if (unitPriceRs == null) {
    return {
      serviceName: entry.name,
      serviceCategory: entry.category,
      quantity,
      unitPriceRs: entry.prices[0],
      totalRs: entry.prices[0] * quantity,
      clean: false,
      reviewCode: 'unit_price_required',
      reviewDetail:
        `${entry.name} has several verified prices (Rs ${entry.prices.join(' / Rs ')}) ` +
        `and the chat does not say which one was paid.`,
    };
  }

  // Cross-check the resolved total against the screenshot amount.
  const totalRs = unitPriceRs * quantity;
  if (amountRs != null && Math.abs(totalRs - amountRs) > 1) {
    return {
      serviceName: entry.name,
      serviceCategory: entry.category,
      quantity,
      unitPriceRs,
      totalRs,
      clean: false,
      reviewCode: 'amount_mismatch',
      reviewDetail:
        `The payment screenshot shows Rs ${amountRs} but ${entry.name} × ${quantity} ` +
        `is Rs ${totalRs} at the verified price.`,
    };
  }

  // Sanity: the resolved pricing must agree with resolveOrderPricing
  // (the POST /api/orders rules). It always does by construction;
  // a disagreement is a bug, so fail to review rather than to a
  // wrong order.
  const resolved = resolveOrderPricing(priceEntries, {
    service_name: entry.name,
    quantity,
    unit_price_rs: unitPriceRs,
  });
  if ('error' in resolved) {
    return {
      serviceName: entry.name,
      serviceCategory: entry.category,
      quantity,
      unitPriceRs,
      totalRs,
      clean: false,
      reviewCode: 'unknown_service',
      reviewDetail: `The verified price list rejected ${entry.name} (${resolved.error}).`,
    };
  }

  return {
    serviceName: resolved.serviceName,
    serviceCategory: resolved.serviceCategory,
    quantity: resolved.quantity,
    unitPriceRs: resolved.unitPriceRs,
    totalRs: resolved.totalRs,
    clean: true,
    reviewCode: null,
    reviewDetail: null,
  };
}

export interface CreateOrderFromOwnerConfirmedPaymentInput {
  accountId: string;
  /** Acting user (the owner who clicked); null when unknown. */
  userId: string | null;
  /** The payment_proofs row for the clicked message. */
  proof: PaymentProof;
  /** Recent conversation turns, oldest first. */
  messages: ChatMessage[];
  /** AI-extracted deal, or null when AI was unavailable / unclear. */
  aiDeal: ExtractedPaymentOrder | null;
}

export interface CreateOrderFromOwnerConfirmedPaymentOptions {
  /** Test seam: verified price entries (skips the store fetch). */
  priceEntries?: StorePriceEntry[];
}

/**
 * Create the order for an owner-confirmed payment screenshot.
 * See the Part 3 section docstring for the guarantees. Throws on
 * a storage failure; never throws for an unclear deal (that
 * becomes a needs-review order instead).
 */
export async function createOrderFromOwnerConfirmedPayment(
  store: PaymentOrderStore,
  input: CreateOrderFromOwnerConfirmedPaymentInput,
  opts: CreateOrderFromOwnerConfirmedPaymentOptions = {},
): Promise<PaymentOrderResult> {
  const { proof } = input;
  const amountRs = proof.amount_rs ?? null;

  // The route looks the proof up by message_id, so this is
  // unreachable in practice — but the row type allows null, and
  // without a message id there is nothing to link the order to.
  if (!proof.message_id) {
    throw new Error('payment proof has no message_id');
  }
  const messageId: string = proof.message_id;

  // 1. Idempotency — already linked, or an order already carries
  //    this message as its proof (e.g. a retry after a partial
  //    failure, or the orders hook attached it in between).
  const linked = await store.findOrderByProofMessageId(messageId);
  if (linked) {
    if (!proof.order_id) {
      // Link the proof row so the next click is a fast no-op.
      await store.linkProofToOrder(messageId, linked.id);
    }
    return {
      outcome: 'already_created',
      order: linked,
      reviewCode: null,
      reviewDetail: null,
      dealSource: null,
    };
  }

  // 2. The deal: AI first, deterministic chat matcher second.
  const priceEntries =
    opts.priceEntries ?? (await getStorePrices());
  const aiDeal = input.aiDeal;
  const chatDeal =
    aiDeal ??
    extractPaymentOrderDeterministic({
      messages: input.messages,
      priceEntries,
      amountRs,
    });
  const dealSource: 'ai' | 'chat' | null = aiDeal
    ? 'ai'
    : chatDeal
      ? 'chat'
      : null;

  const resolved: ResolvedPaymentDeal = chatDeal
    ? resolvePaymentDeal({
        extracted: chatDeal,
        priceEntries,
        amountRs,
      })
    : {
        serviceName: null,
        serviceCategory: null,
        quantity: 1,
        unitPriceRs: 0,
        totalRs: 0,
        clean: false,
        reviewCode: 'unknown_service',
        reviewDetail:
          'The chat does not state what was ordered, so the deal could not be identified.',
      };

  // 3. No duplicate open order for the same service + contact:
  //    attach the screenshot to the existing order instead.
  //    (Unlike Part 4, the existing order is NOT moved to
  //    payment_done — the owner confirms payment separately.)
  if (resolved.clean && resolved.serviceName) {
    const openOrder = await store.findOpenOrderForService(
      proof.contact_id,
      resolved.serviceName,
    );
    if (openOrder) {
      await store.attachProofToOrder(openOrder.id, messageId);
      await store.linkProofToOrder(messageId, openOrder.id);
      return {
        outcome: 'already_created',
        order: openOrder,
        reviewCode: null,
        reviewDetail: null,
        dealSource,
      };
    }
  }

  // 4. Create the order — clean, or needs-review with the reason
  //    on it. Status is always order_placed: payment is never
  //    auto-confirmed.
  const order = await store.insertOrder({
    accountId: input.accountId,
    userId: input.userId,
    contactId: proof.contact_id,
    conversationId: proof.conversation_id,
    serviceName: resolved.serviceName ?? UNCONFIRMED_ORDER_SERVICE_NAME,
    serviceCategory: resolved.serviceCategory,
    quantity: resolved.quantity,
    unitPriceRs: resolved.unitPriceRs,
    totalRs: resolved.totalRs,
    needsReview: !resolved.clean,
    reviewReason: resolved.reviewDetail,
    paymentProofMessageId: messageId,
  });

  // 5. Link the proof row (best-effort: a link failure is logged,
  //    never loses the order — the next click finds the order via
  //    findOrderByProofMessageId and links it then).
  try {
    await store.linkProofToOrder(messageId, order.id);
  } catch (err) {
    console.error(
      '[orders] failed to link payment proof to created order (order kept):',
      err,
    );
  }

  // 6. Side effects (deal mirror + `order.created` ops webhook)
  //    live in the caller (the confirm-order route), like POST
  //    /api/orders does them — a needs-review order is not
  //    mirrored into the Sales Pipeline, but still emits
  //    order.created. The service itself only creates + links.
  return {
    outcome: resolved.clean ? 'created' : 'needs_review',
    order,
    reviewCode: resolved.reviewCode,
    reviewDetail: resolved.reviewDetail,
    dealSource,
  };
}
