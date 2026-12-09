import { describe, it, expect, vi } from 'vitest'
import { FALLBACK_PRICES } from '../store-prices'
import {
  handleOrderPaymentProof,
  handleOrderConfirmIntent,
  resolveWebhookDiscounts,
  type OrdersWebhookStore,
} from './webhook'
import type { Order } from './types'
import { DEFAULT_SALES_SETTINGS } from '../sales/settings'

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: 'order-1',
    account_id: 'account-1',
    user_id: 'user-1',
    contact_id: 'contact-1',
    conversation_id: 'conv-1',
    service_name: 'TikTok 1000 Likes',
    service_category: 'TikTok',
    quantity: 1,
    unit_price_rs: 950,
    total_rs: 950,
    status: 'order_placed',
    discount_rs: 0,
    discount_reason: null,
    promo_code: null,
    bundle_id: null,
    payment_proof_message_id: null,
    payment_proof_at: null,
    created_at: '2026-12-08T00:00:00.000Z',
    updated_at: '2026-12-08T00:00:00.000Z',
    ...overrides,
  }
}

function createFakeStore(
  overrides: Partial<OrdersWebhookStore> = {},
): OrdersWebhookStore & {
  proofSet: Array<{ orderId: string; messageId: string }>
  created: Order[]
  recentTexts: string[]
} {
  const fake: OrdersWebhookStore & {
    proofSet: Array<{ orderId: string; messageId: string }>
    created: Order[]
    recentTexts: string[]
  } = {
    proofSet: [],
    created: [],
    recentTexts: ['TikTok 1000 Likes ki price kya hai?'],
    async findOpenPlacedOrder() {
      return makeOrder()
    },
    async findOpenOrderForService() {
      return null
    },
    async setPaymentProof(orderId, messageId) {
      fake.proofSet.push({ orderId, messageId })
    },
    async recentCustomerTexts() {
      return [...fake.recentTexts]
    },
    async createOrder(input) {
      const order = makeOrder({
        id: `order-created-${fake.created.length + 1}`,
        ...input,
      })
      fake.created.push(order)
      return order
    },
    ...overrides,
  }
  return fake
}

describe('handleOrderPaymentProof', () => {
  it('records the image message as proof and keeps the order placed', async () => {
    const store = createFakeStore()
    const order = await handleOrderPaymentProof(store, {
      conversationId: 'conv-1',
      messageId: 'msg-image-1',
    })
    expect(order?.payment_proof_message_id).toBe('msg-image-1')
    expect(store.proofSet).toEqual([
      { orderId: 'order-1', messageId: 'msg-image-1' },
    ])
  })

  it('does nothing when there is no open order_placed order', async () => {
    const store = createFakeStore({
      findOpenPlacedOrder: async () => null,
    })
    const order = await handleOrderPaymentProof(store, {
      conversationId: 'conv-1',
      messageId: 'msg-image-1',
    })
    expect(order).toBeNull()
    expect(store.proofSet).toEqual([])
  })

  it('does not overwrite an existing proof', async () => {
    const store = createFakeStore({
      findOpenPlacedOrder: async () =>
        makeOrder({ payment_proof_message_id: 'msg-old' }),
    })
    const order = await handleOrderPaymentProof(store, {
      conversationId: 'conv-1',
      messageId: 'msg-image-1',
    })
    expect(order?.payment_proof_message_id).toBe('msg-old')
    expect(store.proofSet).toEqual([])
  })

  it('fails open when the store throws', async () => {
    const store = createFakeStore({
      findOpenPlacedOrder: async () => {
        throw new Error('db down')
      },
    })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const order = await handleOrderPaymentProof(store, {
      conversationId: 'conv-1',
      messageId: 'msg-image-1',
    })
    expect(order).toBeNull()
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})

describe('handleOrderConfirmIntent', () => {
  const base = {
    accountId: 'account-1',
    userId: 'user-1',
    conversationId: 'conv-1',
    contactId: 'contact-1',
    priceEntries: FALLBACK_PRICES,
  }

  it('creates an order_placed order when the intent + service match', async () => {
    const store = createFakeStore()
    const order = await handleOrderConfirmIntent(store, {
      ...base,
      text: 'bhej do',
    })
    expect(order).not.toBeNull()
    expect(order).toMatchObject({
      service_name: 'TikTok 1000 Likes',
      service_category: 'TikTok',
      quantity: 1,
      unit_price_rs: 950,
      total_rs: 950,
      status: 'order_placed',
    })
    expect(store.created).toHaveLength(1)
  })

  it('uses a stated quantity', async () => {
    const store = createFakeStore()
    const order = await handleOrderConfirmIntent(store, {
      ...base,
      text: 'bhej do, 2 pcs',
    })
    expect(order).toMatchObject({ quantity: 2, total_rs: 1900 })
  })

  it('creates nothing when the text has no confirm intent', async () => {
    const store = createFakeStore()
    const order = await handleOrderConfirmIntent(store, {
      ...base,
      text: 'price kya hai?',
    })
    expect(order).toBeNull()
    expect(store.created).toHaveLength(0)
  })

  it('creates nothing when no service matches confidently', async () => {
    const store = createFakeStore()
    store.recentTexts = ['Netflix premium chahiye']
    const order = await handleOrderConfirmIntent(store, {
      ...base,
      text: 'bhej do',
    })
    expect(order).toBeNull()
    expect(store.created).toHaveLength(0)
  })

  it('does not duplicate an already-open order for the same service', async () => {
    const store = createFakeStore({
      findOpenOrderForService: async () => makeOrder(),
    })
    const order = await handleOrderConfirmIntent(store, {
      ...base,
      text: 'bhej do',
    })
    expect(order).toBeNull()
    expect(store.created).toHaveLength(0)
  })

  it('fails open when the store throws', async () => {
    const store = createFakeStore({
      recentCustomerTexts: async () => {
        throw new Error('db down')
      },
    })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const order = await handleOrderConfirmIntent(store, {
      ...base,
      text: 'bhej do',
    })
    expect(order).toBeNull()
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })

  it('persists the agreed negotiated discount on the order', async () => {
    const store = createFakeStore()
    store.recentTexts = [
      'TikTok 1000 Likes ki price kya hai?',
      '10% discount de do, promo code AH10',
    ]
    const order = await handleOrderConfirmIntent(store, {
      ...base,
      text: 'bhej do',
    })
    expect(order).toMatchObject({
      service_name: 'TikTok 1000 Likes',
      negotiatedPct: 10,
      promoCode: 'AH10',
      referralCode: null,
    })
    // The negotiated 10% is within the default 10% floor, so it is
    // persisted on the stored row; the unknown promo code is ignored.
    expect(store.created[0]).toMatchObject({
      discount_rs: 95,
      discount_reason: 'Negotiated 10%: -Rs 95',
      promo_code: null,
    })
    expect(store.created[0]).not.toHaveProperty('negotiatedPct')
    expect(store.created[0]).not.toHaveProperty('promoCode')
  })

  it('returns null sales details for a plain confirm', async () => {
    const store = createFakeStore()
    const order = await handleOrderConfirmIntent(store, {
      ...base,
      text: 'bhej do',
    })
    expect(order).toMatchObject({
      negotiatedPct: null,
      promoCode: null,
      referralCode: null,
    })
  })

  it('clamps to the default floor when the store has no sales lookups', async () => {
    // A store without the optional Phase 1 methods (older deploy)
    // still creates the order — settings fall back to the defaults,
    // so the agreed 20% is clamped to the default 10% floor.
    const store = createFakeStore()
    store.recentTexts = [
      'TikTok 1000 Likes ki price kya hai?',
      '20% discount de do',
    ]
    const order = await handleOrderConfirmIntent(store, {
      ...base,
      text: 'bhej do',
    })
    expect(order).not.toBeNull()
    expect(store.created[0]).toMatchObject({
      discount_rs: 95,
      discount_reason: 'Negotiated 10%: -Rs 95',
      promo_code: null,
    })
  })
})

describe('resolveWebhookDiscounts', () => {
  const details = {
    negotiatedPct: null as number | null,
    promoCode: null as string | null,
    referralCode: null as string | null,
  }
  const input = {
    accountId: 'account-1',
    contactId: 'contact-1',
    subtotal: 1000,
  }

  function salesStore(
    overrides: Partial<OrdersWebhookStore> = {},
  ): OrdersWebhookStore {
    return {
      async findOpenPlacedOrder() {
        return null
      },
      async findOpenOrderForService() {
        return null
      },
      async setPaymentProof() {},
      async recentCustomerTexts() {
        return []
      },
      async createOrder(orderInput) {
        return makeOrder({ ...orderInput })
      },
      async getSalesSettings() {
        return { account_id: 'account-1', ...DEFAULT_SALES_SETTINGS }
      },
      async findActivePromoCode() {
        return null
      },
      async incrementPromoUses() {},
      async findContactByReferralCode() {
        return null
      },
      async countDeliveredOrders() {
        return 0
      },
      async recordReferral() {},
      ...overrides,
    }
  }

  it('clamps a negotiated percent above the owner floor', async () => {
    const store = salesStore({
      async getSalesSettings() {
        return {
          account_id: 'account-1',
          ...DEFAULT_SALES_SETTINGS,
          negotiation_max_discount_pct: 5,
        }
      },
    })
    const result = await resolveWebhookDiscounts(store, {
      ...input,
      details: { ...details, negotiatedPct: 25 },
    })
    expect(result.discountRs).toBe(50)
    expect(result.discountReason).toBe('Negotiated 5%: -Rs 50')
  })

  it('applies a valid percent promo code', async () => {
    const store = salesStore({
      async findActivePromoCode() {
        return {
          id: 'promo-1',
          discount_type: 'percent',
          discount_value: 20,
          uses_count: 2,
        }
      },
    })
    const result = await resolveWebhookDiscounts(store, {
      ...input,
      details: { ...details, promoCode: 'SAVE20' },
    })
    expect(result.discountRs).toBe(200)
    expect(result.promoCode).toBe('SAVE20')
    expect(result.promoRow).toEqual({ id: 'promo-1', uses_count: 2 })
  })

  it('ignores an invalid promo code (order still gets other discounts)', async () => {
    const store = salesStore({
      async findActivePromoCode() {
        return null
      },
    })
    const result = await resolveWebhookDiscounts(store, {
      ...input,
      details: { ...details, promoCode: 'NOPE', negotiatedPct: 10 },
    })
    expect(result.promoCode).toBeNull()
    expect(result.discountRs).toBe(100)
  })

  it('applies the loyalty discount when the delivered count qualifies', async () => {
    const store = salesStore({
      async countDeliveredOrders() {
        return 3
      },
    })
    const result = await resolveWebhookDiscounts(store, {
      ...input,
      details,
    })
    expect(result.discountRs).toBe(50)
    expect(result.discountReason).toBe('Loyalty 5%: -Rs 50')
  })

  it('applies a referral discount and records the referrer', async () => {
    const store = salesStore({
      async findContactByReferralCode() {
        return { id: 'contact-referrer' }
      },
    })
    const result = await resolveWebhookDiscounts(store, {
      ...input,
      details: { ...details, referralCode: 'AH-ABCDEF' },
    })
    expect(result.discountRs).toBe(50)
    expect(result.referrerContactId).toBe('contact-referrer')
    expect(result.referralCode).toBe('AH-ABCDEF')
    expect(result.referralCutRs).toBe(50)
  })

  it('ignores a self-referral', async () => {
    const store = salesStore({
      async findContactByReferralCode() {
        return { id: 'contact-1' }
      },
    })
    const result = await resolveWebhookDiscounts(store, {
      ...input,
      details: { ...details, referralCode: 'AH-ABCDEF' },
    })
    expect(result.discountRs).toBe(0)
    expect(result.referrerContactId).toBeNull()
  })

  it('fails open to no discount when a lookup throws', async () => {
    const store = salesStore({
      async getSalesSettings() {
        throw new Error('db down')
      },
    })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await resolveWebhookDiscounts(store, {
      ...input,
      details: { ...details, negotiatedPct: 10, promoCode: 'SAVE20' },
    })
    expect(result.discountRs).toBe(0)
    expect(result.promoCode).toBeNull()
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})
