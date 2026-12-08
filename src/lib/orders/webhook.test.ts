import { describe, it, expect, vi } from 'vitest'
import { FALLBACK_PRICES } from '../store-prices'
import {
  handleOrderPaymentProof,
  handleOrderConfirmIntent,
  type OrdersWebhookStore,
} from './webhook'
import type { Order } from './types'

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
    unit_price_rs: 150,
    total_rs: 150,
    status: 'order_placed',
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
      unit_price_rs: 150,
      total_rs: 150,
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
    expect(order).toMatchObject({ quantity: 2, total_rs: 300 })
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
})
