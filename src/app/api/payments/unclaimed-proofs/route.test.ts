import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  conversation: { id: 'conv-1' } as Record<string, unknown> | null,
  convError: null as { message: string } | null,
  rows: [] as Record<string, unknown>[],
  proofsError: null as { code?: string; message: string } | null,
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'agent',
    supabase: {
      from: (table: string) => {
        if (table === 'conversations') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: h.conversation,
                    error: h.convError,
                  }),
                }),
              }),
            }),
          }
        }
        if (table === 'payment_proofs') {
          // Chainable stand-in: every filter returns the chain,
          // limit() resolves with the preset rows.
          const chain: Record<string, unknown> = {}
          for (const m of ['eq', 'is', 'in', 'order']) {
            chain[m] = () => chain
          }
          chain.select = () => chain
          chain.limit = async () => ({
            data: h.rows,
            error: h.proofsError,
          })
          return chain
        }
        throw new Error(`unexpected table ${table}`)
      },
    },
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 403,
  }),
}))

import { GET } from './route'

type Res = { status: number; body: Record<string, unknown> }

function get(url: string) {
  return GET(new Request(url)) as unknown as Promise<Res>
}

function row(partial: Record<string, unknown> = {}) {
  return {
    message_id: 'wamid.proof-1',
    amount_rs: 150,
    sender_number: '03123456789',
    sender_name: 'Test Sender',
    classification: 'unknown',
    vision_status: 'done',
    order_id: null,
    created_at: '2026-12-09T08:00:00Z',
    ...partial,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.conversation = { id: 'conv-1' }
  h.convError = null
  h.rows = []
  h.proofsError = null
})

describe('GET /api/payments/unclaimed-proofs', () => {
  it('requires conversation_id', async () => {
    const res = await get('http://t/api/payments/unclaimed-proofs')
    expect(res.status).toBe(400)
  })

  it('404s for an unknown conversation', async () => {
    h.conversation = null
    const res = await get(
      'http://t/api/payments/unclaimed-proofs?conversation_id=conv-nope',
    )
    expect(res.status).toBe(404)
  })

  it('returns only unclaimed payment screenshots', async () => {
    h.rows = [
      row({ message_id: 'wamid.a' }),
      row({
        message_id: 'wamid.b',
        classification: 'payment_proof',
        amount_rs: 589,
      }),
      // Already linked to an order — not claimable (SQL filters
      // it, the helper re-checks it).
      row({ message_id: 'wamid.c', order_id: 'order-1' }),
      // Vision said "not a payment".
      row({ message_id: 'wamid.d', classification: 'other' }),
      // Vision has not run yet.
      row({ message_id: 'wamid.e', vision_status: 'pending' }),
    ]
    const res = await get(
      'http://t/api/payments/unclaimed-proofs?conversation_id=conv-1',
    )
    expect(res.status).toBe(200)
    const proofs = res.body.proofs as { message_id: string }[]
    expect(proofs.map((p) => p.message_id)).toEqual(['wamid.a', 'wamid.b'])
  })

  it('fails open with an empty list when the table is missing', async () => {
    h.proofsError = { code: '42P01', message: 'relation does not exist' }
    const res = await get(
      'http://t/api/payments/unclaimed-proofs?conversation_id=conv-1',
    )
    expect(res.status).toBe(200)
    expect(res.body.proofs).toEqual([])
  })
})
