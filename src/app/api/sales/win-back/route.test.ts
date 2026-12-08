import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  contacts: [] as Record<string, unknown>[],
  conversations: [] as Record<string, unknown>[],
  messages: [] as Record<string, unknown>[],
  orders: [] as Record<string, unknown>[],
  errors: {} as Record<string, { message: string; code?: string } | null>,
  insertPayload: null as Record<string, unknown> | null,
  insertResult: { data: { id: 'bc-1' }, error: null } as {
    data: { id: string } | null
    error: { message: string } | null
  },
  upsertPayload: null as unknown,
}))

function tableData(table: string): Record<string, unknown>[] {
  switch (table) {
    case 'contacts':
      return h.contacts
    case 'conversations':
      return h.conversations
    case 'messages':
      return h.messages
    case 'orders':
      return h.orders
    default:
      return []
  }
}

function chain(table: string) {
  // Thenable chain: awaiting any select-chain resolves to the canned
  // { data, error } for that table; insert().select().single() is a
  // real promise so POST can read the inserted id.
  const c: Record<string, (...args: unknown[]) => unknown> = {
    select: () => c,
    eq: () => c,
    in: () => c,
    order: () => c,
    limit: () => c,
    insert: (...args: unknown[]) => {
      h.insertPayload = args[0] as Record<string, unknown>
      return c
    },
    upsert: (...args: unknown[]) => {
      h.upsertPayload = args[0]
      return c
    },
    single: () => Promise.resolve(h.insertResult),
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

import { GET, POST } from './route'

const NOW = Date.parse('2026-12-08T14:00:00Z')
const DAY = 24 * 60 * 60 * 1000
const iso = (ms: number) => new Date(ms).toISOString()

function getRequest(days?: string) {
  const url = `http://localhost/api/sales/win-back${days ? `?days=${days}` : ''}`
  return { url } as unknown as Request
}

function postRequest(body: unknown) {
  return { json: async () => body } as unknown as Request
}

describe('GET /api/sales/win-back', () => {
  beforeEach(() => {
    h.contacts = [
      { id: 'c-1', name: 'Ayesha', phone: '+923001111111', is_blocked: false },
      { id: 'c-2', name: 'Bilal', phone: '+923002222222', is_blocked: false },
      { id: 'c-3', name: 'Blocked', phone: '+923003333333', is_blocked: true },
    ]
    h.conversations = [
      { id: 'conv-1', contact_id: 'c-1' },
      { id: 'conv-2', contact_id: 'c-2' },
      { id: 'conv-3', contact_id: 'c-3' },
    ]
    h.messages = [
      { conversation_id: 'conv-1', created_at: iso(NOW - 40 * DAY) },
      { conversation_id: 'conv-2', created_at: iso(NOW - 5 * DAY) },
      { conversation_id: 'conv-3', created_at: iso(NOW - 90 * DAY) },
    ]
    h.orders = []
    h.errors = {}
  })

  it('lists inactive contacts, skipping recent and blocked ones', async () => {
    const res = await GET(getRequest('30'))
    expect(res.status).toBe(200)
    const rows = (res as unknown as { body: { contact_id: string }[] }).body
    expect(rows.map((r) => r.contact_id)).toEqual(['c-1'])
  })

  it('treats a missing table as an empty audience, never a 500', async () => {
    h.errors = { contacts: { message: 'relation "contacts" does not exist', code: '42P01' } }
    const res = await GET(getRequest('30'))
    expect(res.status).toBe(200)
    expect(res.body).toEqual([])
  })
})

describe('POST /api/sales/win-back', () => {
  beforeEach(() => {
    h.contacts = [
      { id: 'c-1', name: 'Ayesha', phone: '+923001111111', is_blocked: false },
    ]
    h.conversations = [{ id: 'conv-1', contact_id: 'c-1' }]
    h.messages = [{ conversation_id: 'conv-1', created_at: iso(NOW - 40 * DAY) }]
    h.orders = []
    h.errors = {}
    h.insertPayload = null
    h.insertResult = { data: { id: 'bc-1' }, error: null }
  })

  it('creates a DRAFT broadcast (never live) and returns its id + audience', async () => {
    const res = await POST(postRequest({ days: 30, message: 'Miss you! Come back for 10% off.' }))
    expect(res.status).toBe(200)
    const body = (res as unknown as { body: Record<string, unknown> }).body
    expect(body.broadcast_id).toBe('bc-1')
    expect(body.audience_count).toBe(1)
    expect(body.status).toBe('draft')
    expect(h.insertPayload).toMatchObject({
      status: 'draft',
      template_name: '',
      total_recipients: 1,
    })
    const audienceFilter = h.insertPayload?.audience_filter as Record<string, unknown>
    expect(audienceFilter.winBackMessage).toBe('Miss you! Come back for 10% off.')
    expect(audienceFilter.csvContacts).toEqual([{ phone: '+923001111111', name: 'Ayesha' }])
  })

  it('rejects an empty message', async () => {
    const res = await POST(postRequest({ days: 30, message: '   ' }))
    expect(res.status).toBe(400)
    expect(h.insertPayload).toBeNull()
  })

  it('rejects a message over the 1024-char cap', async () => {
    const res = await POST(postRequest({ days: 30, message: 'x'.repeat(1025) }))
    expect(res.status).toBe(400)
    expect(h.insertPayload).toBeNull()
  })

  it('rejects when there is nobody to win back', async () => {
    h.messages = [{ conversation_id: 'conv-1', created_at: iso(NOW - 5 * DAY) }]
    const res = await POST(postRequest({ days: 30, message: 'Come back!' }))
    expect(res.status).toBe(400)
    expect(h.insertPayload).toBeNull()
  })
})
