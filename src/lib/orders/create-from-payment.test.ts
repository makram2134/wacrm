import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  createOrderFromPayment,
  type CreateOrderFromPaymentInput,
} from './create-from-payment'
import type { PaymentVisionResult } from '../payments/vision'
import type { StorePriceEntry } from '../store-prices'

const PRICES: StorePriceEntry[] = [
  { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [150] },
  { category: 'TikTok', name: 'TikTok 1000 Followers', prices: [459, 589] },
]

const VISION: PaymentVisionResult = {
  amount_rs: 150,
  sender_number: '03123456789',
  sender_name: 'Test Sender',
  is_payment_screenshot: true,
}

function baseInput(
  partial: Partial<CreateOrderFromPaymentInput> = {},
): CreateOrderFromPaymentInput {
  return {
    accountId: 'acct-1',
    userId: 'user-1',
    contactId: 'contact-1',
    conversationId: 'conv-1',
    serviceName: 'TikTok 1000 Likes',
    paymentProofMessageId: 'wamid.proof-1',
    paymentProofAt: '2026-12-09T08:00:00Z',
    vision: VISION,
    paymentVerified: true,
    ...partial,
  }
}

interface FakeOrderRow {
  id: string
  account_id: string
  contact_id: string
  service_name: string
  status: string
  total_rs: number
  [key: string]: unknown
}

/**
 * Minimal in-memory Supabase stand-in: only the chains
 * `createOrderFromPayment` uses (contacts / conversations /
 * orders lookups, orders insert + update).
 */
function fakeDb(opts: {
  contactExists?: boolean
  conversationExists?: boolean
  openOrder?: FakeOrderRow | null
} = {}) {
  const orders: FakeOrderRow[] = opts.openOrder ? [{ ...opts.openOrder }] : []
  const inserts: Record<string, unknown>[] = []
  const updates: { id: string; values: Record<string, unknown> }[] = []

  const chainFor = (table: string) => {
    const chain: Record<string, unknown> = {}
    const self = () => chain
    chain.select = () => chain
    chain.eq = () => chain
    chain.in = () => chain
    chain.limit = () => chain
    chain.insert = (payload: Record<string, unknown>) => {
      inserts.push(payload)
      return chain
    }
    chain.update = (values: Record<string, unknown>) => {
      const row = orders[0]
      if (row) {
        Object.assign(row, values)
        updates.push({ id: String(row.id), values })
      }
      return chain
    }
    chain.maybeSingle = () => {
      if (table === 'contacts') {
        return Promise.resolve({
          data: opts.contactExists === false ? null : { id: 'contact-1' },
          error: null,
        })
      }
      if (table === 'conversations') {
        return Promise.resolve({
          data:
            opts.conversationExists === false ? null : { id: 'conv-1' },
          error: null,
        })
      }
      // orders: the open-order lookup.
      return Promise.resolve({ data: orders[0] ?? null, error: null })
    }
    chain.single = () => {
      if (inserts.length > 0 && table === 'orders') {
        const payload = inserts[inserts.length - 1]
        const row: FakeOrderRow = {
          id: `order-${inserts.length}`,
          account_id: 'acct-1',
          contact_id: 'contact-1',
          service_name: String(payload.service_name),
          status: String(payload.status),
          total_rs: Number(payload.total_rs),
          ...payload,
        }
        orders.push(row)
        return Promise.resolve({ data: row, error: null })
      }
      return Promise.resolve({ data: orders[0] ?? null, error: null })
    }
    return chain as unknown as SupabaseClient
  }

  const db = {
    from: (table: string) => chainFor(table),
  } as unknown as SupabaseClient
  return { db, orders, inserts, updates }
}

describe('createOrderFromPayment', () => {
  it('refuses when the payment was not explicitly confirmed', async () => {
    const { db, inserts } = fakeDb()
    const result = await createOrderFromPayment(
      db,
      baseInput({ paymentVerified: false }),
      { priceEntries: PRICES, sideEffects: false },
    )
    expect(result).toEqual({ ok: false, error: 'payment_not_verified' })
    expect(inserts).toHaveLength(0)
  })

  it('refuses when the image is not a payment screenshot', async () => {
    const { db } = fakeDb()
    const result = await createOrderFromPayment(
      db,
      baseInput({ vision: { ...VISION, is_payment_screenshot: false } }),
      { priceEntries: PRICES, sideEffects: false },
    )
    expect(result).toEqual({ ok: false, error: 'not_a_payment_screenshot' })
  })

  it('refuses when vision read a different amount than the order total', async () => {
    const { db } = fakeDb()
    const result = await createOrderFromPayment(
      db,
      baseInput({ vision: { ...VISION, amount_rs: 999 } }),
      { priceEntries: PRICES, sideEffects: false },
    )
    expect(result).toEqual({ ok: false, error: 'payment_amount_mismatch' })
  })

  it('refuses an unknown service and a wrong tier price', async () => {
    const { db } = fakeDb()
    const unknown = await createOrderFromPayment(
      db,
      baseInput({ serviceName: 'Moon Followers 1K' }),
      { priceEntries: PRICES, sideEffects: false },
    )
    expect(unknown).toEqual({ ok: false, error: 'unknown_service' })
    const wrongTier = await createOrderFromPayment(
      db,
      baseInput({
        serviceName: 'TikTok 1000 Followers',
        unitPriceRs: 123,
        vision: { ...VISION, amount_rs: null },
      }),
      { priceEntries: PRICES, sideEffects: false },
    )
    expect(wrongTier).toEqual({ ok: false, error: 'invalid_unit_price' })
  })

  it('refuses when the contact does not belong to the account', async () => {
    const { db } = fakeDb({ contactExists: false })
    const result = await createOrderFromPayment(
      db,
      baseInput(),
      { priceEntries: PRICES, sideEffects: false },
    )
    expect(result).toEqual({ ok: false, error: 'contact_not_found' })
  })

  it('creates the order directly at payment_done with the proof attached', async () => {
    const { db, inserts } = fakeDb()
    const result = await createOrderFromPayment(
      db,
      baseInput({ quantity: 2, vision: { ...VISION, amount_rs: 300 } }),
      { priceEntries: PRICES, sideEffects: false },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.created).toBe(true)
    expect(result.transitioned).toBe(false)
    expect(result.order.status).toBe('payment_done')
    expect(result.order.total_rs).toBe(300)
    expect(result.order.payment_proof_message_id).toBe('wamid.proof-1')
    expect(inserts[0].status).toBe('payment_done')
  })

  it('runs an existing order_placed order to payment_done instead of duplicating', async () => {
    const { db, inserts, updates } = fakeDb({
      openOrder: {
        id: 'order-old',
        account_id: 'acct-1',
        contact_id: 'contact-1',
        service_name: 'TikTok 1000 Likes',
        status: 'order_placed',
        total_rs: 150,
      },
    })
    const result = await createOrderFromPayment(
      db,
      baseInput(),
      { priceEntries: PRICES, sideEffects: false },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.created).toBe(false)
    expect(result.transitioned).toBe(true)
    expect(result.order.id).toBe('order-old')
    expect(result.order.status).toBe('payment_done')
    expect(inserts).toHaveLength(0)
    expect(updates[0].values.status).toBe('payment_done')
    expect(updates[0].values.payment_proof_message_id).toBe('wamid.proof-1')
  })

  it('returns an already-paid order as-is (idempotent re-run)', async () => {
    const { db, inserts, updates } = fakeDb({
      openOrder: {
        id: 'order-paid',
        account_id: 'acct-1',
        contact_id: 'contact-1',
        service_name: 'TikTok 1000 Likes',
        status: 'payment_done',
        total_rs: 150,
      },
    })
    const result = await createOrderFromPayment(
      db,
      baseInput(),
      { priceEntries: PRICES, sideEffects: false },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.created).toBe(false)
    expect(result.transitioned).toBe(false)
    expect(result.order.id).toBe('order-paid')
    expect(inserts).toHaveLength(0)
    expect(updates).toHaveLength(0)
  })
})
