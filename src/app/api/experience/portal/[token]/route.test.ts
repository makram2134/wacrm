import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  calls: [] as Array<{ table: string; method: string; args: unknown[] }>,
  tokenRow: null as Record<string, unknown> | null,
  tokenError: null as { code: string; message: string } | null,
  contact: null as Record<string, unknown> | null,
  orders: [] as Record<string, unknown>[],
  ordersError: null as { code: string; message: string } | null,
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}))

// Keep the real pure token helpers; only the DB client is stubbed.
vi.mock('@/lib/experience/portal', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/experience/portal')>()

  function makeBuilder(table: string) {
    const record = (method: string, args: unknown[]) => {
      h.calls.push({ table, method, args })
    }
    // Per-table result for the terminal call: maybeSingle for the
    // lookups, the awaited builder itself for the update/orders.
    const terminal = () => {
      if (table === 'portal_tokens') return { data: h.tokenRow, error: h.tokenError }
      if (table === 'contacts') return { data: h.contact, error: null }
      return { data: h.orders, error: h.ordersError }
    }
    const builder: Record<string, unknown> = {
      select: (...args: unknown[]) => {
        record('select', args)
        return builder
      },
      eq: (...args: unknown[]) => {
        record('eq', args)
        return builder
      },
      order: (...args: unknown[]) => {
        record('order', args)
        return builder
      },
      limit: (...args: unknown[]) => {
        record('limit', args)
        return builder
      },
      update: (...args: unknown[]) => {
        record('update', args)
        return builder
      },
      maybeSingle: async () => terminal(),
      single: async () => terminal(),
      // supabase-js builders are thenable — awaiting one executes it.
      // The update chain and the orders list both end this way.
      then: (resolve: (value: unknown) => void) => resolve(terminal()),
    }
    return builder
  }

  return {
    ...original,
    portalSupabase: () => ({
      from: (table: string) => makeBuilder(table),
    }),
  }
})

import { GET } from './route'
import { generatePortalToken } from '@/lib/experience/portal'

type Res = { status: number; body: Record<string, unknown> }

function get(token: string) {
  return GET(new Request('http://t/api/experience/portal/x'), {
    params: Promise.resolve({ token }),
  }) as unknown as Promise<Res>
}

const TOKEN_ROW = {
  id: 'tok-1',
  account_id: 'acc-1',
  contact_id: 'contact-1',
  expires_at: '2027-01-07T12:00:00.000Z',
}

const CONTACT = { id: 'contact-1', name: 'Ayesha', phone: '03120000000' }

const ORDERS = [
  {
    id: 'ord-1',
    service_name: 'TikTok Likes 1K',
    service_category: 'TikTok',
    quantity: 1,
    unit_price_rs: 150,
    total_rs: 150,
    discount_rs: 0,
    status: 'delivered',
    created_at: '2026-12-01T10:00:00.000Z',
  },
]

beforeEach(() => {
  h.calls = []
  h.tokenRow = { ...TOKEN_ROW }
  h.tokenError = null
  h.contact = { ...CONTACT }
  h.orders = [...ORDERS]
  h.ordersError = null
})

describe('GET /api/experience/portal/[token]', () => {
  it('returns only that contact’s orders for a valid token', async () => {
    const { token } = generatePortalToken()

    const res = await get(token)

    expect(res.status).toBe(200)
    expect(res.body.contact).toEqual({ name: 'Ayesha', phone: '03120000000' })
    expect(res.body.orders).toEqual(ORDERS)
    // The orders query is scoped to the token's account AND contact —
    // never a bare list. This is the leak check.
    const orderEqs = h.calls.filter(
      (c) => c.table === 'orders' && c.method === 'eq',
    )
    expect(orderEqs).toContainEqual({ table: 'orders', method: 'eq', args: ['account_id', 'acc-1'] })
    expect(orderEqs).toContainEqual({ table: 'orders', method: 'eq', args: ['contact_id', 'contact-1'] })
    // The response carries no account_id / user_id / payment proof.
    expect(JSON.stringify(res.body)).not.toContain('acc-1')
    expect(JSON.stringify(res.body)).not.toContain('payment_proof')
  })

  it('returns 404 for a malformed token without touching the DB', async () => {
    const res = await get('short')

    expect(res.status).toBe(404)
    expect(res.body).toEqual({ error: 'portal link not found' })
    expect(h.calls).toEqual([])
  })

  it('returns 404 for an unknown token', async () => {
    h.tokenRow = null
    const { token } = generatePortalToken()

    const res = await get(token)

    expect(res.status).toBe(404)
    expect(res.body).toEqual({ error: 'portal link not found' })
  })

  it('returns 404 for an expired token', async () => {
    h.tokenRow = { ...TOKEN_ROW, expires_at: '2026-12-01T00:00:00.000Z' }
    const { token } = generatePortalToken()

    const res = await get(token)

    expect(res.status).toBe(404)
    expect(res.body).toEqual({ error: 'portal link not found' })
  })

  it('returns 404 (not a 500) when the migration has not been applied', async () => {
    h.tokenError = {
      code: '42P01',
      message: 'relation "portal_tokens" does not exist',
    }
    const { token } = generatePortalToken()

    const res = await get(token)

    expect(res.status).toBe(404)
    expect(res.body).toEqual({ error: 'portal link not found' })
  })

  it('returns an empty order list when the orders table is missing', async () => {
    h.ordersError = {
      code: '42P01',
      message: 'relation "orders" does not exist',
    }
    const { token } = generatePortalToken()

    const res = await get(token)

    expect(res.status).toBe(200)
    expect(res.body.orders).toEqual([])
  })
})
