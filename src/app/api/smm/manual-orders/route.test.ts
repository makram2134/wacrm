import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  type Row = Record<string, unknown>
  type Filter = { col: string; op: 'eq' | 'in'; value: unknown }
  type Sort = { col: string; ascending: boolean }

  const state: {
    missingTable: boolean
    contacts: Row[]
    conversations: Row[]
    orders: Row[]
    manualOrders: Row[]
  } = {
    missingTable: false,
    contacts: [],
    conversations: [],
    orders: [],
    manualOrders: [],
  }

  function tableRows(table: string): Row[] {
    if (table === 'contacts') return state.contacts
    if (table === 'conversations') return state.conversations
    if (table === 'orders') return state.orders
    if (table === 'manual_orders') return state.manualOrders
    return []
  }

  class FakeQuery {
    private table: string
    private filters: Filter[] = []
    private sorts: Sort[] = []
    private limitN: number | null = null

    constructor(table: string) {
      this.table = table
    }

    select() {
      return this
    }

    eq(col: string, value: unknown) {
      this.filters.push({ col, op: 'eq', value })
      return this
    }

    in(col: string, value: unknown[]) {
      this.filters.push({ col, op: 'in', value })
      return this
    }

    order(col: string, opts: { ascending: boolean }) {
      this.sorts.push({ col, ascending: opts.ascending })
      return this
    }

    limit(n: number) {
      this.limitN = n
      return this
    }

    private rows() {
      if (this.table === 'manual_orders' && state.missingTable) {
        return null
      }
      let rows = [...tableRows(this.table)]
      for (const f of this.filters) {
        rows = rows.filter((r) =>
          f.op === 'eq'
            ? r[f.col] === f.value
            : (f.value as unknown[]).includes(r[f.col]),
        )
      }
      // Apply sorts last-added first (stable sort keeps the
      // first-added spec primary).
      for (const s of [...this.sorts].reverse()) {
        rows.sort((a, b) => {
          const av = String(a[s.col] ?? '')
          const bv = String(b[s.col] ?? '')
          if (av === bv) return 0
          return (av < bv ? -1 : 1) * (s.ascending ? 1 : -1)
        })
      }
      if (this.limitN !== null) rows = rows.slice(0, this.limitN)
      return rows
    }

    async maybeSingle() {
      const rows = this.rows()
      if (rows === null) {
        return {
          data: null,
          error: {
            code: '42P01',
            message: 'relation "manual_orders" does not exist',
          },
        }
      }
      return { data: rows[0] ?? null, error: null }
    }

    async single() {
      const rows = this.rows()
      if (rows === null) {
        return {
          data: null,
          error: {
            code: '42P01',
            message: 'relation "manual_orders" does not exist',
          },
        }
      }
      return { data: rows[0] ?? null, error: null }
    }

    insert(input: Row) {
      return {
        select: () => ({
          single: async () => {
            if (this.table === 'manual_orders' && state.missingTable) {
              return {
                data: null,
                error: {
                  code: '42P01',
                  message: 'relation "manual_orders" does not exist',
                },
              }
            }
            const now = new Date().toISOString()
            const contact = state.contacts.find(
              (c) => c.id === input.contact_id,
            )
            const row: Row = {
              id: 'manual-new',
              last_panel_status: null,
              last_checked_at: null,
              last_progress_notified_at: null,
              completion_notified_at: null,
              created_at: now,
              updated_at: now,
              ...input,
              contact: contact
                ? { id: contact.id, name: contact.name, phone: contact.phone }
                : null,
            }
            state.manualOrders.push(row)
            return { data: row, error: null }
          },
        }),
      }
    }
  }

  return {
    state,
    makeClient: () => ({ from: (table: string) => new FakeQuery(table) }),
  }
})

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}))

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    supabase: h.makeClient(),
  }),
  requireRole: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin',
    supabase: h.makeClient(),
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 500,
  }),
}))

import { POST } from './route'

type Res = { status: number; body: Record<string, unknown> }

function post(body: Record<string, unknown> | string) {
  return POST(
    new Request('http://t/api/smm/manual-orders', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>
}

const TIKTOK_LINK = 'https://vt.tiktok.com/ZSG1WXQKD/'

function baseBody(overrides: Record<string, unknown> = {}) {
  return { conversation_id: 'conv-1', service_link: TIKTOK_LINK, ...overrides }
}

beforeEach(() => {
  h.state.missingTable = false
  h.state.contacts = [
    { id: 'contact-1', name: 'Test Customer', phone: '+923001234567' },
    { id: 'contact-2', name: 'Other Customer', phone: '+923009999999' },
  ]
  h.state.conversations = [
    { id: 'conv-1', contact_id: 'contact-1', account_id: 'acc-1' },
    { id: 'conv-other', contact_id: 'contact-2', account_id: 'acc-2' },
    { id: 'conv-nocontact', contact_id: null, account_id: 'acc-1' },
    { id: 'conv-noorder', contact_id: 'contact-1', account_id: 'acc-1' },
    { id: 'conv-any', contact_id: 'contact-1', account_id: 'acc-1' },
  ]
  h.state.orders = [
    {
      id: 'order-placed',
      conversation_id: 'conv-1',
      status: 'order_placed',
      service_name: 'Cheapest TikTok 1000 View',
      updated_at: '2026-12-09T05:00:00Z',
      created_at: '2026-12-09T05:00:00Z',
    },
    {
      id: 'order-paid',
      conversation_id: 'conv-1',
      status: 'payment_done',
      service_name: 'Cheapest TikTok 1000 View',
      updated_at: '2026-12-09T05:07:00Z',
      created_at: '2026-12-09T05:07:00Z',
    },
    {
      id: 'order-any',
      conversation_id: 'conv-any',
      status: 'order_placed',
      service_name: 'TikTok Likes 1K',
      updated_at: '2026-12-09T05:00:00Z',
      created_at: '2026-12-09T05:00:00Z',
    },
  ]
  h.state.manualOrders = []
})

describe('POST /api/smm/manual-orders validation', () => {
  it('rejects a missing conversation_id with 400', async () => {
    const res = await post({ service_link: TIKTOK_LINK })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/conversation_id/)
  })

  it('rejects a missing service_link with 400', async () => {
    const res = await post({ conversation_id: 'conv-1' })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/service_link/)
  })

  it('rejects unknown fields with 400', async () => {
    const res = await post(baseBody({ order_id: 'order-paid', extra: 1 }))
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/unknown field/)
    expect(h.state.manualOrders).toHaveLength(0)
  })

  it('rejects invalid JSON with 400, never 500', async () => {
    const res = await post('not json{')
    expect(res.status).toBe(400)
  })

  it('rejects a non-URL service_link with 400', async () => {
    const res = await post(baseBody({ service_link: 'not a url' }))
    expect(res.status).toBe(400)
  })

  it('rejects a non-http(s) URL with 400', async () => {
    const res = await post(baseBody({ service_link: 'ftp://example.com/v.mp4' }))
    expect(res.status).toBe(400)
  })

  it('rejects a payment link with 400 (not a service link)', async () => {
    const res = await post(
      baseBody({ service_link: 'https://jazzcash.com.pk/pay/123' }),
    )
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('not a service link')
    expect(h.state.manualOrders).toHaveLength(0)
  })

  it('rejects a panel_order_id over 64 chars with 400', async () => {
    const res = await post(baseBody({ panel_order_id: 'x'.repeat(65) }))
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/panel_order_id/)
    expect(h.state.manualOrders).toHaveLength(0)
  })

  it('returns 404 for a conversation from another account', async () => {
    const res = await post(baseBody({ conversation_id: 'conv-other' }))
    expect(res.status).toBe(404)
    expect(res.body.error).toBe('conversation not found')
    expect(h.state.manualOrders).toHaveLength(0)
  })

  it('returns 404 for a conversation that does not exist', async () => {
    const res = await post(baseBody({ conversation_id: 'conv-missing' }))
    expect(res.status).toBe(404)
  })

  it('returns 400 when the conversation has no contact', async () => {
    const res = await post(baseBody({ conversation_id: 'conv-nocontact' }))
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/no contact/)
  })

  it('returns 400 when the conversation has no order at all', async () => {
    const res = await post(baseBody({ conversation_id: 'conv-noorder' }))
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('no order for this conversation')
    expect(h.state.manualOrders).toHaveLength(0)
  })
})

describe('POST /api/smm/manual-orders dedupe', () => {
  it('returns 409 with the existing id when the order already has an entry', async () => {
    h.state.manualOrders = [
      {
        id: 'manual-existing',
        account_id: 'acc-1',
        order_id: 'order-paid',
        contact_id: 'contact-1',
        conversation_id: 'conv-1',
        service_name: 'Cheapest TikTok 1000 View',
        service_link: 'https://www.tiktok.com/@user/video/999',
        service_type: 'tiktok_video',
        status: 'completed',
        panel_order_id: '1785119',
        created_at: '2026-12-09T05:10:00Z',
        updated_at: '2026-12-09T05:10:00Z',
      },
    ]
    const res = await post(baseBody())
    expect(res.status).toBe(409)
    expect(res.body.existing_id).toBe('manual-existing')
    expect(res.body.error).toMatch(/never resurrected/)
    expect(h.state.manualOrders).toHaveLength(1)
  })

  it('returns 409 with the existing id for an active entry with the same conversation + link', async () => {
    h.state.manualOrders = [
      {
        id: 'manual-active',
        account_id: 'acc-1',
        order_id: 'order-other',
        contact_id: 'contact-1',
        conversation_id: 'conv-1',
        service_name: 'TikTok Likes 1K',
        service_link: TIKTOK_LINK,
        service_type: 'tiktok_video',
        status: 'placed',
        panel_order_id: '555',
        created_at: '2026-12-09T05:10:00Z',
        updated_at: '2026-12-09T05:10:00Z',
      },
    ]
    const res = await post(baseBody())
    expect(res.status).toBe(409)
    expect(res.body.existing_id).toBe('manual-active')
    expect(h.state.manualOrders).toHaveLength(1)
  })

  it('does NOT dedupe against a terminal entry for the same conversation + link', async () => {
    h.state.manualOrders = [
      {
        id: 'manual-terminal',
        account_id: 'acc-1',
        order_id: 'order-other',
        contact_id: 'contact-1',
        conversation_id: 'conv-1',
        service_name: 'TikTok Likes 1K',
        service_link: TIKTOK_LINK,
        service_type: 'tiktok_video',
        status: 'completed',
        panel_order_id: '555',
        created_at: '2026-12-09T05:10:00Z',
        updated_at: '2026-12-09T05:10:00Z',
      },
    ]
    const res = await post(baseBody())
    expect(res.status).toBe(201)
  })
})

describe('POST /api/smm/manual-orders happy path', () => {
  it('creates an awaiting_order_id entry without a panel Order ID', async () => {
    const res = await post(baseBody())
    expect(res.status).toBe(201)
    const order = res.body.order as Record<string, unknown>
    expect(order.status).toBe('awaiting_order_id')
    expect(order.service_type).toBe('tiktok_video')
    expect(order.service_link).toBe(TIKTOK_LINK)
    // order_id derivation: latest payment_done order wins over the
    // older order_placed one in the same conversation.
    expect(order.order_id).toBe('order-paid')
    expect(order.service_name).toBe('Cheapest TikTok 1000 View')
    expect(order.contact_id).toBe('contact-1')
    expect(order.panel_order_id).toBeNull()
    expect(order.contact).toMatchObject({
      id: 'contact-1',
      phone: '+923001234567',
    })
    expect(h.state.manualOrders).toHaveLength(1)
  })

  it('creates a placed entry with a panel Order ID', async () => {
    const res = await post(baseBody({ panel_order_id: '1785119' }))
    expect(res.status).toBe(201)
    const order = res.body.order as Record<string, unknown>
    expect(order.status).toBe('placed')
    expect(order.panel_order_id).toBe('1785119')
    expect(order.service_type).toBe('tiktok_video')
    expect(order.order_id).toBe('order-paid')
  })

  it('falls back to the latest order of any status when none is payment_done', async () => {
    const res = await post(baseBody({ conversation_id: 'conv-any' }))
    expect(res.status).toBe(201)
    const order = res.body.order as Record<string, unknown>
    expect(order.order_id).toBe('order-any')
    expect(order.service_name).toBe('TikTok Likes 1K')
    expect(order.status).toBe('awaiting_order_id')
  })

  it('returns 503 when the manual_orders table is missing', async () => {
    h.state.missingTable = true
    const res = await post(baseBody())
    expect(res.status).toBe(503)
    expect(res.body.error).toMatch(/migration 081/)
    expect(h.state.manualOrders).toHaveLength(0)
  })
})
