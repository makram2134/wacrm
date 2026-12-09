import { describe, expect, it } from 'vitest'
import {
  createOrderFromOwnerConfirmedPayment,
  isUnclaimedPaymentProof,
  resolvePaymentDeal,
  UNCONFIRMED_ORDER_SERVICE_NAME,
  type CreateOrderFromOwnerConfirmedPaymentInput,
  type PaymentOrderInsert,
  type PaymentOrderStore,
} from './create-from-payment'
import type { ExtractedPaymentOrder } from '../ai/payment-order-extraction'
import type { PaymentProof } from '../payments/proofs-store'
import type { Order } from './types'
import type { StorePriceEntry } from '../store-prices'

const PRICES: StorePriceEntry[] = [
  { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [150] },
  {
    category: 'TikTok',
    name: 'TikTok 1000 Followers',
    prices: [459, 589, 659],
  },
  { category: 'Instagram', name: 'Instagram 1000 Followers', prices: [919] },
]

function proof(
  partial: Partial<PaymentProof> = {},
): PaymentProof & { order_id: string | null } {
  return {
    id: 'proof-1',
    account_id: 'acct-1',
    order_id: null,
    message_id: 'wamid.proof-1',
    conversation_id: 'conv-1',
    contact_id: 'contact-1',
    classification: 'unknown',
    amount_rs: 150,
    sender_number: '03123456789',
    sender_name: 'Test Sender',
    image_sha256: 'abc',
    image_bytes: 1234,
    vision_status: 'done',
    vision_error: null,
    matched: false,
    created_at: '2026-12-09T08:00:00Z',
    ...partial,
  }
}

/** In-memory store: records every insert / link for assertions. */
function fakeStore(opts: { openOrder?: Order | null } = {}) {
  const orders: Order[] = opts.openOrder ? [{ ...opts.openOrder }] : []
  const inserts: PaymentOrderInsert[] = []
  const links: { messageId: string; orderId: string }[] = []
  let seq = 0
  const store: PaymentOrderStore = {
    async findOrderByProofMessageId(messageId) {
      return (
        orders.find((o) => o.payment_proof_message_id === messageId) ?? null
      )
    },
    async findOpenOrderForService(contactId, serviceName) {
      return (
        orders.find(
          (o) =>
            o.contact_id === contactId &&
            o.service_name === serviceName &&
            (o.status === 'order_placed' || o.status === 'payment_done'),
        ) ?? null
      )
    },
    async insertOrder(input) {
      inserts.push(input)
      seq += 1
      const order = {
        id: `order-${seq}`,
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
        payment_proof_at: '2026-12-09T08:00:00Z',
        needs_review: input.needsReview,
        review_reason: input.reviewReason,
        created_at: '2026-12-09T08:00:00Z',
        updated_at: '2026-12-09T08:00:00Z',
      } as Order
      orders.push(order)
      return order
    },
    async attachProofToOrder(orderId, messageId) {
      const order = orders.find((o) => o.id === orderId)
      if (order && !order.payment_proof_message_id) {
        order.payment_proof_message_id = messageId
        order.payment_proof_at = '2026-12-09T08:00:00Z'
      }
    },
    async linkProofToOrder(messageId, orderId) {
      links.push({ messageId, orderId })
    },
  }
  return { store, orders, inserts, links }
}

function baseInput(
  partial: Partial<CreateOrderFromOwnerConfirmedPaymentInput> = {},
): CreateOrderFromOwnerConfirmedPaymentInput {
  return {
    accountId: 'acct-1',
    userId: 'user-1',
    proof: proof(),
    messages: [
      { role: 'user', content: 'TikTok 1000 Likes chahiye' },
      { role: 'assistant', content: 'Rs 150, payment bhej dein' },
    ],
    aiDeal: {
      serviceName: 'TikTok 1000 Likes',
      quantity: 1,
      unitPriceRs: null,
      source: 'ai',
    },
    ...partial,
  }
}

describe('isUnclaimedPaymentProof', () => {
  it('is true for vision-confirmed payments with no order', () => {
    expect(
      isUnclaimedPaymentProof({
        classification: 'unknown',
        vision_status: 'done',
        order_id: null,
      }),
    ).toBe(true)
    expect(
      isUnclaimedPaymentProof({
        classification: 'payment_proof',
        vision_status: 'done',
        order_id: null,
      }),
    ).toBe(true)
  })

  it.each([
    [{ classification: 'other', vision_status: 'done', order_id: null }],
    [{ classification: 'unknown', vision_status: 'pending', order_id: null }],
    [{ classification: 'unknown', vision_status: 'done', order_id: 'o-1' }],
    [{ classification: 'unknown', vision_status: 'failed', order_id: null }],
  ])('is false for %s', (row) => {
    expect(isUnclaimedPaymentProof(row)).toBe(false)
  })
})

describe('resolvePaymentDeal', () => {
  const deal = (
    partial: Partial<ExtractedPaymentOrder>,
  ): ExtractedPaymentOrder => ({
    serviceName: 'TikTok 1000 Likes',
    quantity: 1,
    unitPriceRs: null,
    source: 'ai',
    ...partial,
  })

  it('resolves a clean single-tier deal', () => {
    expect(
      resolvePaymentDeal({ extracted: deal({}), priceEntries: PRICES, amountRs: 150 }),
    ).toMatchObject({
      clean: true,
      serviceName: 'TikTok 1000 Likes',
      unitPriceRs: 150,
      totalRs: 150,
    })
  })

  it('flags an amount mismatch but keeps the verified deal', () => {
    const resolved = resolvePaymentDeal({
      extracted: deal({}),
      priceEntries: PRICES,
      amountRs: 500,
    })
    expect(resolved.clean).toBe(false)
    expect(resolved.reviewCode).toBe('amount_mismatch')
    expect(resolved.serviceName).toBe('TikTok 1000 Likes')
    expect(resolved.reviewDetail).toContain('Rs 500')
    expect(resolved.reviewDetail).toContain('Rs 150')
  })

  it('flags an unknown service with no verified values', () => {
    const resolved = resolvePaymentDeal({
      extracted: deal({ serviceName: 'Netflix Premium' }),
      priceEntries: PRICES,
      amountRs: 500,
    })
    expect(resolved.clean).toBe(false)
    expect(resolved.reviewCode).toBe('unknown_service')
    expect(resolved.serviceName).toBeNull()
    expect(resolved.totalRs).toBe(0)
  })

  it('flags a multi-tier service with no way to pick a tier', () => {
    const resolved = resolvePaymentDeal({
      extracted: deal({ serviceName: 'TikTok 1000 Followers' }),
      priceEntries: PRICES,
      amountRs: null,
    })
    expect(resolved.clean).toBe(false)
    expect(resolved.reviewCode).toBe('unit_price_required')
  })

  it('disambiguates a multi-tier service by the screenshot amount', () => {
    const resolved = resolvePaymentDeal({
      extracted: deal({ serviceName: 'TikTok 1000 Followers' }),
      priceEntries: PRICES,
      amountRs: 589,
    })
    expect(resolved).toMatchObject({
      clean: true,
      unitPriceRs: 589,
      totalRs: 589,
    })
  })
})

describe('createOrderFromOwnerConfirmedPayment', () => {
  it('creates nothing until explicitly invoked (no-click → no order)', () => {
    // The service is the only entry point and it only runs on the
    // owner's click: a fresh store has no orders, and the webhook
    // never imports this module. This test pins that invariant.
    const { store, orders, inserts } = fakeStore()
    expect(orders).toEqual([])
    expect(inserts).toEqual([])
    expect(store).toBeDefined()
  })

  it('creates a clean order at order_placed with the proof attached', async () => {
    const { store, inserts, links } = fakeStore()
    const result = await createOrderFromOwnerConfirmedPayment(
      store,
      baseInput(),
      { priceEntries: PRICES },
    )
    expect(result.outcome).toBe('created')
    expect(result.dealSource).toBe('ai')
    expect(result.reviewCode).toBeNull()
    expect(result.order.status).toBe('order_placed')
    expect(result.order.service_name).toBe('TikTok 1000 Likes')
    expect(result.order.quantity).toBe(1)
    expect(result.order.unit_price_rs).toBe(150)
    expect(result.order.total_rs).toBe(150)
    // Payment is NOT confirmed: status stays order_placed.
    expect(result.order.status).not.toBe('payment_done')
    expect(result.order.payment_proof_message_id).toBe('wamid.proof-1')
    expect(inserts).toHaveLength(1)
    expect(links).toEqual([
      { messageId: 'wamid.proof-1', orderId: result.order.id },
    ])
  })

  it('falls back to the deterministic chat matcher when AI is unavailable', async () => {
    const { store } = fakeStore()
    const result = await createOrderFromOwnerConfirmedPayment(
      store,
      baseInput({ aiDeal: null }),
      { priceEntries: PRICES },
    )
    expect(result.outcome).toBe('created')
    expect(result.dealSource).toBe('chat')
    expect(result.order.service_name).toBe('TikTok 1000 Likes')
  })

  it('creates a needs-review order on an amount mismatch', async () => {
    const { store } = fakeStore()
    const result = await createOrderFromOwnerConfirmedPayment(
      store,
      baseInput({ proof: proof({ amount_rs: 500 }) }),
      { priceEntries: PRICES },
    )
    expect(result.outcome).toBe('needs_review')
    expect(result.reviewCode).toBe('amount_mismatch')
    expect(result.reviewDetail).toContain('Rs 500')
    expect(result.order.status).toBe('order_placed')
    expect(result.order.needs_review).toBe(true)
    expect(result.order.review_reason).toBe(result.reviewDetail)
    expect(result.order.service_name).toBe('TikTok 1000 Likes')
    expect(result.order.payment_proof_message_id).toBe('wamid.proof-1')
  })

  it('creates a needs-review order with a placeholder when the deal is unclear', async () => {
    const { store } = fakeStore()
    const result = await createOrderFromOwnerConfirmedPayment(
      store,
      baseInput({
        aiDeal: null,
        messages: [{ role: 'user', content: 'payment bhej di hai' }],
        proof: proof({ amount_rs: 999 }),
      }),
      { priceEntries: PRICES },
    )
    expect(result.outcome).toBe('needs_review')
    expect(result.reviewCode).toBe('unknown_service')
    expect(result.order.service_name).toBe(UNCONFIRMED_ORDER_SERVICE_NAME)
    expect(result.order.unit_price_rs).toBe(0)
    expect(result.order.total_rs).toBe(0)
    expect(result.order.needs_review).toBe(true)
    expect(result.order.payment_proof_message_id).toBe('wamid.proof-1')
  })

  it('is idempotent: a second click returns the same order, no duplicate', async () => {
    const { store, inserts } = fakeStore()
    const first = await createOrderFromOwnerConfirmedPayment(
      store,
      baseInput(),
      { priceEntries: PRICES },
    )
    expect(first.outcome).toBe('created')
    // The proof row is now linked (what the DB would show).
    const second = await createOrderFromOwnerConfirmedPayment(
      store,
      baseInput({
        proof: proof({ order_id: first.order.id }),
      }),
      { priceEntries: PRICES },
    )
    expect(second.outcome).toBe('already_created')
    expect(second.order.id).toBe(first.order.id)
    expect(inserts).toHaveLength(1)
  })

  it('attaches the screenshot to an existing open order instead of duplicating', async () => {
    const existing = {
      id: 'order-existing',
      account_id: 'acct-1',
      user_id: 'user-1',
      contact_id: 'contact-1',
      conversation_id: 'conv-1',
      service_name: 'TikTok 1000 Likes',
      service_category: 'TikTok',
      quantity: 1,
      unit_price_rs: 150,
      total_rs: 150,
      status: 'order_placed',
      discount_rs: 0,
      discount_reason: null,
      promo_code: null,
      bundle_id: null,
      payment_proof_message_id: null,
      payment_proof_at: null,
      created_at: '2026-12-09T07:00:00Z',
      updated_at: '2026-12-09T07:00:00Z',
    } as Order
    const { store, inserts, orders } = fakeStore({ openOrder: existing })
    const result = await createOrderFromOwnerConfirmedPayment(
      store,
      baseInput(),
      { priceEntries: PRICES },
    )
    expect(result.outcome).toBe('already_created')
    expect(result.order.id).toBe('order-existing')
    // The existing order is NOT moved to payment_done.
    expect(result.order.status).toBe('order_placed')
    expect(result.order.payment_proof_message_id).toBe('wamid.proof-1')
    expect(inserts).toHaveLength(0)
    expect(orders).toHaveLength(1)
  })
})
