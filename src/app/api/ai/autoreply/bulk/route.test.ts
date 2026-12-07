import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  /** Awaited results, consumed in order (one per query the route runs). */
  results: [] as Array<{ data: unknown; error: unknown }>,
  calls: [] as Array<{ method: string; args: unknown[] }>,
  updatePatches: [] as Array<Record<string, unknown>>,
}))

function makeChain() {
  const chain: Record<string, (...args: unknown[]) => unknown> = {}
  const record =
    (method: string) =>
    (...args: unknown[]) => {
      h.calls.push({ method, args })
      if (method === 'update') h.updatePatches.push(args[0] as Record<string, unknown>)
      return chain
    }
  for (const m of ['select', 'eq', 'gte', 'in', 'order', 'limit', 'update']) {
    chain[m] = record(m)
  }
  // Thenable: each await consumes the next queued result.
  ;(chain as unknown as Record<string, unknown>).then = (
    resolve: (v: unknown) => void,
  ) => {
    const next = h.results.shift() ?? { data: [], error: null }
    resolve(next)
  }
  return chain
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
  requireRole: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'agent',
    supabase: { from: () => makeChain() },
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 403,
  }),
  UnauthorizedError: class UnauthorizedError extends Error {},
}))

import { GET, POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'
import { startOfTodayKarachi } from '@/lib/ai/autoreply-transitions'

type Res = { status: number; body: Record<string, unknown> }

function post(body: Record<string, unknown>) {
  return POST(
    new Request('http://t/api/ai/autoreply/bulk', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>
}

function get() {
  return GET() as unknown as Promise<Res>
}

beforeEach(() => {
  __resetRateLimitForTests()
  h.results = []
  h.calls = []
  h.updatePatches = []
})

describe('GET /api/ai/autoreply/bulk — pinned-on chats list', () => {
  it('returns the pinned chats with a total', async () => {
    h.results = [
      {
        data: [
          {
            id: 'c1',
            last_message_at: '2026-12-07T10:00:00Z',
            ai_autoreply_disabled: false,
            ai_autoreply_override: true,
            assigned_agent_id: null,
            contact: { name: 'Ayesha', phone: '+92 300 1111111' },
          },
        ],
        error: null,
      },
    ]
    const res = await get()
    expect(res.status).toBe(200)
    expect(res.body.total).toBe(1)
    expect(
      (res.body.chats as Array<Record<string, unknown>>)[0],
    ).toMatchObject({ id: 'c1', contactName: 'Ayesha' })
    expect(h.calls).toContainEqual({
      method: 'eq',
      args: ['account_id', 'acc-1'],
    })
    expect(h.calls).toContainEqual({
      method: 'eq',
      args: ['ai_autoreply_override', true],
    })
  })
})

describe('POST /api/ai/autoreply/bulk — bulk actions', () => {
  const OFF = {
    ai_autoreply_disabled: true,
    ai_autoreply_override: false,
  }
  const ON = {
    ai_autoreply_disabled: false,
    ai_autoreply_override: true,
    assigned_agent_id: null,
    ai_reply_count: 0,
    ai_handoff_summary: null,
  }

  it('off-selected writes the OFF transition for exactly the given ids, account-scoped', async () => {
    h.results = [{ data: [{ id: 'c1' }, { id: 'c2' }], error: null }]
    const res = await post({
      action: 'off-selected',
      conversation_ids: ['c1', 'c2'],
    })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      success: true,
      action: 'off-selected',
      updated: 2,
    })
    expect(h.updatePatches).toEqual([OFF])
    expect(h.calls).toContainEqual({
      method: 'eq',
      args: ['account_id', 'acc-1'],
    })
    expect(h.calls).toContainEqual({
      method: 'in',
      args: ['id', ['c1', 'c2']],
    })
  })

  it('off-selected rejects an empty id list', async () => {
    const res = await post({ action: 'off-selected', conversation_ids: [] })
    expect(res.status).toBe(400)
    expect(h.updatePatches).toEqual([])
  })

  it('off-all resolves the pinned-on ids server-side, then writes OFF', async () => {
    h.results = [
      { data: [{ id: 'c1' }, { id: 'c2' }], error: null },
      { data: [{ id: 'c1' }, { id: 'c2' }], error: null },
    ]
    const res = await post({ action: 'off-all' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ success: true, updated: 2, capped: false })
    expect(h.updatePatches).toEqual([OFF])
    expect(h.calls).toContainEqual({
      method: 'eq',
      args: ['ai_autoreply_override', true],
    })
  })

  it('on-all writes the ON transition for every conversation in the account', async () => {
    h.results = [
      { data: [{ id: 'c1' }], error: null },
      { data: [{ id: 'c1' }], error: null },
    ]
    const res = await post({ action: 'on-all' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ success: true, updated: 1 })
    expect(h.updatePatches).toEqual([ON])
    // on-all must NOT filter by override — it targets all chats.
    expect(h.calls).not.toContainEqual({
      method: 'eq',
      args: ['ai_autoreply_override', true],
    })
  })

  it('on-today targets only conversations with an inbound message today (Asia/Karachi)', async () => {
    h.results = [
      { data: [{ id: 'c1' }], error: null },
      { data: [{ id: 'c1' }], error: null },
    ]
    const res = await post({ action: 'on-today' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ success: true, updated: 1 })
    expect(h.updatePatches).toEqual([ON])
    expect(h.calls).toContainEqual({
      method: 'gte',
      args: ['last_inbound_at', startOfTodayKarachi().toISOString()],
    })
  })

  it('reports capped:true and touches at most 500 rows when the account is bigger', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => ({ id: `c${i}` }))
    h.results = [
      { data: ids, error: null },
      { data: ids.slice(0, 500), error: null },
    ]
    const res = await post({ action: 'on-all' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ capped: true, updated: 500 })
    const inCall = h.calls.find((c) => c.method === 'in')
    expect((inCall?.args[1] as string[]).length).toBe(500)
  })

  it('returns updated:0 without writing when nothing matches', async () => {
    h.results = [{ data: [], error: null }]
    const res = await post({ action: 'off-all' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ success: true, updated: 0 })
    expect(h.updatePatches).toEqual([])
  })

  it('rejects an unknown action', async () => {
    const res = await post({ action: 'explode-everything' })
    expect(res.status).toBe(400)
    expect(h.updatePatches).toEqual([])
  })
})
