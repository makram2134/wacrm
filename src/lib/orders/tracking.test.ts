import { describe, it, expect } from 'vitest'
import {
  buildOrderStatusReply,
  loadCustomerOpenOrders,
  loadCustomerPastOrders,
  matchesOrderStatusQuestion,
  orderAmountDue,
  orderStatusLabel,
  type OrderStatusItem,
} from './tracking'

describe('matchesOrderStatusQuestion', () => {
  it.each([
    'mera order kahan hai',
    'order kahan hai?',
    'order status',
    'order ka kya hua',
    'delivery kab hogi',
    'order kab milega',
    'order kab ayega',
    'order track karo',
    'track my order',
    'where is my order',
    'when will my order arrive',
    'my order status please',
    'mera order kab milega?',
    'mera order aya ya nahi',
    'order deliver kab hoga',
    'میرا آرڈر کہاں ہے',
    'آرڈر کہاں ہے',
    'آرڈر سٹیٹس بتائیں',
    'آرڈر کا کیا ہوا',
    'ڈیلیوری کب ہوگی',
    'میرا آرڈر کب ملے گا',
  ])('matches %s', (text) => {
    expect(matchesOrderStatusQuestion(text)).toBe(true)
  })

  it.each([
    '',
    '   ',
    'I want to place an order',
    'order karo 1000 likes',
    'mera order cancel karo',
    'order price kya hai',
    'TikTok likes kitne ke hain',
    'mera order confirm karo',
    'hello, kya haal hai',
    'payment kar di hai',
  ])('does not match %s', (text) => {
    expect(matchesOrderStatusQuestion(text)).toBe(false)
  })
})

describe('orderStatusLabel', () => {
  it('labels every known status in plain language', () => {
    expect(orderStatusLabel('order_placed')).toBe(
      'Order placed — payment pending'
    )
    expect(orderStatusLabel('payment_done')).toBe(
      'Payment received — preparing delivery'
    )
    expect(orderStatusLabel('delivered')).toBe('Delivered')
    expect(orderStatusLabel('cancelled')).toBe('Cancelled')
  })

  it('passes unknown statuses through unchanged', () => {
    expect(orderStatusLabel('mystery')).toBe('mystery')
  })
})

describe('orderAmountDue', () => {
  it('subtracts discount and wallet credit', () => {
    expect(
      orderAmountDue({
        total_rs: 1000,
        discount_rs: 100,
        wallet_deducted_rs: 150,
      })
    ).toBe(750)
  })

  it('treats a missing wallet column as zero', () => {
    expect(orderAmountDue({ total_rs: 300, discount_rs: 50 })).toBe(250)
  })

  it('floors at zero', () => {
    expect(
      orderAmountDue({ total_rs: 100, discount_rs: 80, wallet_deducted_rs: 50 })
    ).toBe(0)
  })
})

describe('buildOrderStatusReply', () => {
  const orders: OrderStatusItem[] = [
    {
      id: 'abcdef12-3456-7890-abcd-ef1234567890',
      service_name: 'TikTok 1000 Likes',
      quantity: 2,
      status: 'order_placed',
      amountDueRs: 300,
    },
    {
      id: '12345678-3456-7890-abcd-ef1234567890',
      service_name: 'CapCut Pro Monthly',
      quantity: 1,
      status: 'payment_done',
      amountDueRs: 0,
    },
  ]

  it('lists open orders with labels and amounts due', () => {
    const reply = buildOrderStatusReply(orders, 'Ali')
    expect(reply).toContain('Hi Ali, here is the status of your open order(s):')
    expect(reply).toContain('Order #abcdef12 — TikTok 1000 Likes x2')
    expect(reply).toContain('Order placed — payment pending')
    expect(reply).toContain('Amount due: Rs 300')
    expect(reply).toContain('Order #12345678 — CapCut Pro Monthly')
    expect(reply).toContain('Payment received — preparing delivery')
    expect(reply).toContain('Amount due: Rs 0')
  })

  it('says so politely when there are no open orders', () => {
    expect(buildOrderStatusReply([], 'Ali')).toBe(
      'Hi Ali, you have no open orders with us right now.'
    )
    expect(buildOrderStatusReply([], null)).toBe(
      'Hi there, you have no open orders with us right now.'
    )
  })

  it('labels delivered orders too', () => {
    const reply = buildOrderStatusReply(
      [
        {
          id: 'deadbeef-0000-0000-0000-000000000000',
          service_name: 'YouTube 500 Subs',
          status: 'delivered',
          amountDueRs: 0,
        },
      ],
      'Ali'
    )
    expect(reply).toContain('Delivered')
  })
})

// --- loadCustomerOpenOrders: fake Supabase client ---------------

type FakeQueryResult = { data: unknown[] | null; error: unknown }

function createFakeDb(
  handler: (columns: string) => FakeQueryResult | Promise<FakeQueryResult>
) {
  const calls: string[] = []
  const query = {
    columns: '',
    select(columns: string) {
      this.columns = columns
      calls.push(columns)
      return this
    },
    eq() {
      return this
    },
    in() {
      return this
    },
    order() {
      return this
    },
    limit() {
      return this
    },
    then(resolve: (v: FakeQueryResult) => void, reject: (e: unknown) => void) {
      Promise.resolve(handler(this.columns)).then(resolve, reject)
    },
  }
  return {
    calls,
    db: { from: () => query } as never,
  }
}

describe('loadCustomerOpenOrders', () => {
  const rows = [
    {
      id: 'order-new',
      service_name: 'TikTok 1000 Likes',
      status: 'payment_done',
      total_rs: 300,
      discount_rs: 0,
      wallet_deducted_rs: 50,
      created_at: '2026-12-08T10:00:00.000Z',
    },
    {
      id: 'order-old',
      service_name: 'CapCut Pro Monthly',
      status: 'order_placed',
      total_rs: 1500,
      discount_rs: 100,
      wallet_deducted_rs: 0,
      created_at: '2026-12-07T10:00:00.000Z',
    },
  ]

  it('returns open orders with the amount due computed', async () => {
    const { db } = createFakeDb(() => ({ data: rows, error: null }))
    const result = await loadCustomerOpenOrders(db, 'acc-1', 'contact-1')
    expect(result).toEqual([
      {
        id: 'order-new',
        service_name: 'TikTok 1000 Likes',
        status: 'payment_done',
        amountDueRs: 250,
      },
      {
        id: 'order-old',
        service_name: 'CapCut Pro Monthly',
        status: 'order_placed',
        amountDueRs: 1400,
      },
    ])
  })

  it('returns [] on an empty result', async () => {
    const { db } = createFakeDb(() => ({ data: [], error: null }))
    await expect(
      loadCustomerOpenOrders(db, 'acc-1', 'contact-1')
    ).resolves.toEqual([])
  })

  it('re-reads without the wallet column when migration 075 is not applied', async () => {
    const { db, calls } = createFakeDb((columns) => {
      if (columns.includes('wallet_deducted_rs')) {
        return {
          data: null,
          error: {
            code: '42703',
            message: 'column "wallet_deducted_rs" does not exist',
          },
        }
      }
      return {
        data: [
          {
            id: 'order-1',
            service_name: 'TikTok 1000 Likes',
            status: 'order_placed',
            total_rs: 300,
            discount_rs: 0,
            created_at: '2026-12-08T10:00:00.000Z',
          },
        ],
        error: null,
      }
    })
    const result = await loadCustomerOpenOrders(db, 'acc-1', 'contact-1')
    expect(calls).toHaveLength(2)
    expect(calls[0]).toContain('wallet_deducted_rs')
    expect(calls[1]).not.toContain('wallet_deducted_rs')
    expect(result).toEqual([
      {
        id: 'order-1',
        service_name: 'TikTok 1000 Likes',
        status: 'order_placed',
        amountDueRs: 300,
      },
    ])
  })

  it('re-throws non-column errors', async () => {
    const { db } = createFakeDb(() => ({
      data: null,
      error: { code: '42501', message: 'permission denied' },
    }))
    await expect(
      loadCustomerOpenOrders(db, 'acc-1', 'contact-1')
    ).rejects.toMatchObject({ code: '42501' })
  })
})

describe('loadCustomerPastOrders (deal memory)', () => {
  const rows = [
    {
      id: 'order-new',
      service_name: 'TikTok 1000 Likes',
      quantity: 2,
      total_rs: 300,
      updated_at: '2026-12-05T10:00:00.000Z',
    },
    {
      id: 'order-old',
      service_name: 'CapCut Pro Monthly',
      quantity: 1,
      total_rs: 1500,
      updated_at: '2026-12-01T10:00:00.000Z',
    },
  ]

  it('returns delivered orders with quantity, total and delivered date', async () => {
    const { db } = createFakeDb(() => ({ data: rows, error: null }))
    const result = await loadCustomerPastOrders(db, 'acc-1', 'contact-1')
    expect(result).toEqual([
      {
        id: 'order-new',
        service_name: 'TikTok 1000 Likes',
        quantity: 2,
        total_rs: 300,
        deliveredAt: '2026-12-05T10:00:00.000Z',
      },
      {
        id: 'order-old',
        service_name: 'CapCut Pro Monthly',
        quantity: 1,
        total_rs: 1500,
        deliveredAt: '2026-12-01T10:00:00.000Z',
      },
    ])
  })

  it('returns [] on an empty result', async () => {
    const { db } = createFakeDb(() => ({ data: [], error: null }))
    await expect(
      loadCustomerPastOrders(db, 'acc-1', 'contact-1')
    ).resolves.toEqual([])
  })

  it('fails open to [] on any error (missing table, DB error)', async () => {
    const { db } = createFakeDb(() => ({
      data: null,
      error: { code: '42P01', message: 'relation does not exist' },
    }))
    await expect(
      loadCustomerPastOrders(db, 'acc-1', 'contact-1')
    ).resolves.toEqual([])
  })
})
