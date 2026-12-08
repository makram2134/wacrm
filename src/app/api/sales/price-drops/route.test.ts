import { beforeEach, describe, expect, it, vi } from 'vitest'
import { groupBuyersByService } from './route'

const h = vi.hoisted(() => ({
  snapshots: [] as Record<string, unknown>[],
  orders: [] as Record<string, unknown>[],
  contacts: [] as Record<string, unknown>[],
  errors: {} as Record<string, { message: string; code?: string } | null>,
  upsertPayload: null as unknown,
  upsertError: null as { message: string } | null,
}))

function tableData(table: string): Record<string, unknown>[] {
  switch (table) {
    case 'price_snapshots':
      return h.snapshots
    case 'orders':
      return h.orders
    case 'contacts':
      return h.contacts
    default:
      return []
  }
}

function chain(table: string) {
  const c: Record<string, (...args: unknown[]) => unknown> = {
    select: () => c,
    eq: () => c,
    in: () => c,
    order: () => c,
    limit: () => c,
    upsert: (...args: unknown[]) => {
      h.upsertPayload = args[0]
      return {
        then: (...thenArgs: unknown[]) =>
          Promise.resolve({ data: null, error: h.upsertError }).then(
            thenArgs[0] as (v: unknown) => unknown,
            thenArgs[1] as ((e: unknown) => unknown) | undefined,
          ),
      }
    },
    then: (...args: unknown[]) =>
      Promise.resolve({ data: tableData(table), error: h.errors[table] ?? null }).then(
        args[0] as (v: { data: unknown; error: unknown }) => unknown,
        args[1] as ((e: unknown) => unknown) | undefined,
      ),
  }
  return c
}

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}))

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => ({ accountId: 'acc-1', userId: 'user-1' }),
  requireRole: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'agent',
    supabase: { from: (table: string) => chain(table) },
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 500,
  }),
}))

vi.mock('@/lib/store-prices', () => ({
  getStorePrices: async () => [
    { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [150] },
    { category: 'TikTok', name: 'TikTok 1000 Views', prices: [50] },
  ],
}))

import { GET } from './route'

describe('groupBuyersByService', () => {
  it('groups buyers per service with order counts, most orders first', () => {
    const grouped = groupBuyersByService(
      [
        { contact_id: 'c-1', service_name: 'TikTok 1000 Likes' },
        { contact_id: 'c-1', service_name: 'TikTok 1000 Likes' },
        { contact_id: 'c-2', service_name: 'TikTok 1000 Likes' },
      ],
      [
        { id: 'c-1', name: 'Ayesha', phone: '+923001111111' },
        { id: 'c-2', name: 'Bilal', phone: '+923002222222' },
      ],
    )
    expect(grouped.get('TikTok 1000 Likes')).toEqual([
      { contact_id: 'c-1', name: 'Ayesha', phone: '+923001111111', orders: 2 },
      { contact_id: 'c-2', name: 'Bilal', phone: '+923002222222', orders: 1 },
    ])
  })

  it('skips orders whose contact is unknown', () => {
    const grouped = groupBuyersByService(
      [{ contact_id: 'c-9', service_name: 'TikTok 1000 Likes' }],
      [],
    )
    expect(grouped.get('TikTok 1000 Likes')).toBeUndefined()
  })
})

describe('GET /api/sales/price-drops', () => {
  beforeEach(() => {
    h.snapshots = []
    h.orders = []
    h.contacts = []
    h.errors = {}
    h.upsertPayload = null
    h.upsertError = null
  })

  it('first run: seeds the snapshot and reports no drops', async () => {
    const res = await GET()
    expect(res.status).toBe(200)
    const body = (res as unknown as { body: { drops: unknown[]; snapshot_seeded: boolean } }).body
    expect(body.drops).toEqual([])
    expect(body.snapshot_seeded).toBe(true)
    const upserted = h.upsertPayload as { service_name: string; price_rs: number }[]
    expect(upserted.map((r) => r.service_name).sort()).toEqual([
      'TikTok 1000 Likes',
      'TikTok 1000 Views',
    ])
    expect(upserted.find((r) => r.service_name === 'TikTok 1000 Likes')?.price_rs).toBe(150)
  })

  it('reports a drop with its past buyers and audience ids', async () => {
    h.snapshots = [{ service_name: 'TikTok 1000 Likes', price_rs: 200 }]
    h.orders = [
      { contact_id: 'c-1', service_name: 'TikTok 1000 Likes' },
      { contact_id: 'c-1', service_name: 'TikTok 1000 Likes' },
      { contact_id: 'c-2', service_name: 'TikTok 1000 Likes' },
    ]
    h.contacts = [
      { id: 'c-1', name: 'Ayesha', phone: '+923001111111' },
      { id: 'c-2', name: 'Bilal', phone: '+923002222222' },
    ]
    const res = await GET()
    expect(res.status).toBe(200)
    const body = (
      res as unknown as {
        body: {
          drops: {
            service_name: string
            old_price_rs: number
            new_price_rs: number
            buyers: { contact_id: string; orders: number }[]
            audience_contact_ids: string[]
          }[]
          snapshot_seeded: boolean
        }
      }
    ).body
    expect(body.drops).toHaveLength(1)
    expect(body.drops[0].service_name).toBe('TikTok 1000 Likes')
    expect(body.drops[0].old_price_rs).toBe(200)
    expect(body.drops[0].new_price_rs).toBe(150)
    expect(body.drops[0].buyers).toEqual([
      { contact_id: 'c-1', name: 'Ayesha', phone: '+923001111111', orders: 2 },
      { contact_id: 'c-2', name: 'Bilal', phone: '+923002222222', orders: 1 },
    ])
    expect(body.drops[0].audience_contact_ids).toEqual(['c-1', 'c-2'])
    expect(body.snapshot_seeded).toBe(true)
  })

  it('does not report an unchanged or risen price', async () => {
    h.snapshots = [
      { service_name: 'TikTok 1000 Likes', price_rs: 150 },
      { service_name: 'TikTok 1000 Views', price_rs: 40 },
    ]
    const res = await GET()
    const body = (res as unknown as { body: { drops: unknown[] } }).body
    expect(body.drops).toEqual([])
  })

  it('missing price_snapshots table returns empty drops, never a 500', async () => {
    h.errors = {
      price_snapshots: { message: 'relation "price_snapshots" does not exist', code: '42P01' },
    }
    const res = await GET()
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ drops: [], snapshot_seeded: false })
  })
})
