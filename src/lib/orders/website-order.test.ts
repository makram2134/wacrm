import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  recordWebsiteOrder,
  WEBSITE_ORDER_RECORDED_ACTION,
  type RecordWebsiteOrderArgs,
} from './website-order'
import type { WebsiteOrder } from '../ai/website-order'
import type { StorePriceEntry } from '../store-prices'

const PRICES: StorePriceEntry[] = [
  { category: 'TikTok', name: 'TikTok USA Real 1k Likes', prices: [950] },
  { category: 'Design', name: 'Canva Pro 1 Month', prices: [450] },
]

const PER_1K_ORDER: WebsiteOrder = {
  service: 'TikTok USA Real 1k Likes',
  guarantee: 'Lifetime Guaranteed',
  quantity: 2,
  unit: '1k',
  rateRs: 950,
  totalRs: 1900,
  rawQuantityLabel: '2k (2 × 1k)',
}

const FLAT_ORDER: WebsiteOrder = {
  service: 'Canva Pro 1 Month',
  guarantee: 'No Guarantee',
  quantity: 3,
  unit: 'each',
  rateRs: 450,
  totalRs: 1350,
  rawQuantityLabel: '3',
}

function baseArgs(
  partial: Partial<RecordWebsiteOrderArgs> = {},
): RecordWebsiteOrderArgs {
  return {
    accountId: 'acct-1',
    userId: 'user-1',
    contactId: 'contact-1',
    conversationId: 'conv-1',
    inboundMessageId: 'wamid.order-1',
    order: PER_1K_ORDER,
    ...partial,
  }
}

type Row = Record<string, unknown>

/** Match one `.eq()` filter against a stored row (incl. `details->>`). */
function matchesFilter(row: Row, col: string, value: unknown): boolean {
  if (col.includes('->>')) {
    const [jsonCol, key] = col.split('->>')
    const obj = row[jsonCol] as Row | null | undefined
    return obj?.[key] === value
  }
  return row[col] === value
}

/**
 * Minimal in-memory Supabase stand-in: only the chains
 * `recordWebsiteOrder` uses (audit_log marker lookup + insert,
 * orders insert).
 */
function fakeDb(opts: {
  markerLookupError?: Error | null
  legacyDb?: boolean
} = {}) {
  const orders: Row[] = []
  const auditLog: Row[] = []
  const inserts: { table: string; payload: Row }[] = []

  const chainFor = (table: string) => {
    const filters: { col: string; value: unknown }[] = []
    let orderCol = ''
    let ascending = true
    let limitN: number | null = null
    let pendingInsert: Row | null = null
    let lastInserted: Row | null = null
    const chain: Record<string, unknown> = {}
    chain.select = () => chain
    chain.eq = (col: string, value: unknown) => {
      filters.push({ col, value })
      return chain
    }
    chain.order = (col: string, o?: { ascending?: boolean }) => {
      orderCol = col
      ascending = o?.ascending ?? true
      return chain
    }
    chain.limit = (n: number) => {
      limitN = n
      return chain
    }
    chain.insert = (payload: Row) => {
      inserts.push({ table, payload })
      pendingInsert = payload
      // The module awaits the audit_log insert directly (no
      // .single()), like the real client executes it on await —
      // so materialise it here. Orders inserts materialise in
      // .single() below.
      if (table === 'audit_log') {
        lastInserted = {
          id: `audit-${auditLog.length + 1}`,
          created_at: new Date().toISOString(),
          ...payload,
        }
        auditLog.push(lastInserted)
      }
      return chain
    }
    chain.maybeSingle = () => {
      if (opts.markerLookupError && table === 'audit_log') {
        return Promise.resolve({ data: null, error: opts.markerLookupError })
      }
      if (table === 'audit_log') {
        let rows = auditLog.filter((row) =>
          filters.every((f) => matchesFilter(row, f.col, f.value)),
        )
        if (orderCol) {
          rows = [...rows].sort((a, b) => {
            const av = String(a[orderCol] ?? '')
            const bv = String(b[orderCol] ?? '')
            return ascending
              ? av.localeCompare(bv)
              : bv.localeCompare(av)
          })
        }
        if (limitN != null) rows = rows.slice(0, limitN)
        return Promise.resolve({ data: rows[0] ?? null, error: null })
      }
      return Promise.resolve({ data: null, error: null })
    }
    chain.single = () => {
      if (!pendingInsert) {
        return Promise.resolve({ data: null, error: null })
      }
      if (table === 'orders') {
        // Pre-082 database: the review columns do not exist yet.
        if (opts.legacyDb && 'needs_review' in pendingInsert) {
          return Promise.resolve({
            data: null,
            error: {
              code: '42703',
              message: 'column "needs_review" does not exist',
            },
          })
        }
        const row: Row = {
          id: `order-${orders.length + 1}`,
          created_at: new Date().toISOString(),
          ...pendingInsert,
        }
        orders.push(row)
        return Promise.resolve({ data: row, error: null })
      }
      if (table === 'audit_log') {
        return Promise.resolve({ data: lastInserted, error: null })
      }
      return Promise.resolve({ data: null, error: null })
    }
    return chain as unknown as SupabaseClient
  }

  const db = {
    from: (table: string) => chainFor(table),
  } as unknown as SupabaseClient
  return { db, orders, auditLog, inserts }
}

describe('recordWebsiteOrder', () => {
  it('inserts every parsed field with status order_placed and no proof', async () => {
    const { db, orders, auditLog, inserts } = fakeDb()
    const result = await recordWebsiteOrder(db, baseArgs())

    expect(result.created).toBe(true)
    expect(result.orderId).toBe('order-1')
    expect(orders).toHaveLength(1)
    const payload = inserts.find((i) => i.table === 'orders')?.payload
    expect(payload).toMatchObject({
      account_id: 'acct-1',
      user_id: 'user-1',
      contact_id: 'contact-1',
      conversation_id: 'conv-1',
      service_name: 'TikTok USA Real 1k Likes',
      service_category: null,
      quantity: 2,
      unit_price_rs: 950,
      total_rs: 1900,
      status: 'order_placed',
      needs_review: false,
      review_reason: null,
    })
    // No payment is attached: no proof columns, no payment_done.
    expect(payload).not.toHaveProperty('payment_proof_message_id')
    expect(payload).not.toHaveProperty('payment_proof_at')
    expect(payload?.status).not.toBe('payment_done')

    // The dedupe marker carries the message id and the order id.
    expect(auditLog).toHaveLength(1)
    const marker = auditLog[0]
    expect(marker.action).toBe(WEBSITE_ORDER_RECORDED_ACTION)
    expect(marker.entity_type).toBe('order')
    expect(marker.entity_id).toBe('order-1')
    expect(marker.details).toMatchObject({
      meta_message_id: 'wamid.order-1',
      conversation_id: 'conv-1',
      order_id: 'order-1',
      service_name: 'TikTok USA Real 1k Likes',
      total_rs: 1900,
    })
  })

  it('derives service_category from supplied price entries, never guesses', async () => {
    const { db, inserts } = fakeDb()
    await recordWebsiteOrder(db, baseArgs(), { priceEntries: PRICES })
    const payload = inserts.find((i) => i.table === 'orders')?.payload
    expect(payload?.service_category).toBe('TikTok')

    // Unknown service + entries: null, not an invented category.
    const { db: db2, inserts: inserts2 } = fakeDb()
    await recordWebsiteOrder(
      db2,
      baseArgs({ order: { ...PER_1K_ORDER, service: 'Moon Followers 1K' } }),
      { priceEntries: PRICES },
    )
    expect(
      inserts2.find((i) => i.table === 'orders')?.payload?.service_category,
    ).toBeNull()
  })

  it('duplicate call with the same inboundMessageId returns created:false and inserts nothing', async () => {
    const { db, orders, inserts } = fakeDb()
    const first = await recordWebsiteOrder(db, baseArgs())
    expect(first).toEqual({ orderId: 'order-1', created: true })

    const second = await recordWebsiteOrder(db, baseArgs())
    expect(second).toEqual({ orderId: 'order-1', created: false })
    expect(orders).toHaveLength(1)
    expect(inserts.filter((i) => i.table === 'orders')).toHaveLength(1)
  })

  it('different message, same service creates a second order', async () => {
    const { db, orders } = fakeDb()
    const first = await recordWebsiteOrder(db, baseArgs())
    const second = await recordWebsiteOrder(
      db,
      baseArgs({ inboundMessageId: 'wamid.order-2' }),
    )
    expect(first.created).toBe(true)
    expect(second.created).toBe(true)
    expect(second.orderId).toBe('order-2')
    expect(second.orderId).not.toBe(first.orderId)
    expect(orders).toHaveLength(2)
  })

  it('flat-service shape maps quantity/unit/total correctly', async () => {
    const { db, inserts } = fakeDb()
    const result = await recordWebsiteOrder(
      db,
      baseArgs({
        inboundMessageId: 'wamid.order-flat',
        order: FLAT_ORDER,
      }),
      { priceEntries: PRICES },
    )
    expect(result).toEqual({ orderId: 'order-1', created: true })
    const payload = inserts.find((i) => i.table === 'orders')?.payload
    expect(payload).toMatchObject({
      service_name: 'Canva Pro 1 Month',
      service_category: 'Design',
      quantity: 3,
      unit_price_rs: 450,
      total_rs: 1350,
      status: 'order_placed',
    })
  })

  it('retries without discount/review columns on a pre-migration database', async () => {
    const { db, orders, inserts } = fakeDb({ legacyDb: true })
    const result = await recordWebsiteOrder(db, baseArgs())
    expect(result).toEqual({ orderId: 'order-1', created: true })
    expect(orders).toHaveLength(1)
    const attempts = inserts.filter((i) => i.table === 'orders')
    expect(attempts).toHaveLength(2)
    expect(attempts[1].payload).not.toHaveProperty('needs_review')
    expect(attempts[1].payload).not.toHaveProperty('discount_rs')
    expect(attempts[1].payload).toMatchObject({
      service_name: 'TikTok USA Real 1k Likes',
      total_rs: 1900,
      status: 'order_placed',
    })
  })

  it('throws (fail-open) when the marker lookup fails', async () => {
    const { db, inserts } = fakeDb({
      markerLookupError: new Error('db down'),
    })
    await expect(recordWebsiteOrder(db, baseArgs())).rejects.toThrow(
      'db down',
    )
    expect(inserts.filter((i) => i.table === 'orders')).toHaveLength(0)
  })

  it('throws when inboundMessageId is empty', async () => {
    const { db, inserts } = fakeDb()
    await expect(
      recordWebsiteOrder(db, baseArgs({ inboundMessageId: '  ' })),
    ).rejects.toThrow('inboundMessageId is required')
    expect(inserts).toHaveLength(0)
  })
})
