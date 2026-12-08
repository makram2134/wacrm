import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  templates: [] as Record<string, unknown>[],
  listError: null as { code: string; message: string } | null,
  inserted: null as Record<string, unknown> | null,
  insertError: null as { code: string; message: string } | null,
  insertArgs: null as Record<string, unknown> | null,
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}))

vi.mock('@/lib/auth/account', () => {
  function makeBuilder() {
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      order: () => builder,
      insert: (row: Record<string, unknown>) => {
        h.insertArgs = row
        return builder
      },
      single: async () => ({ data: h.inserted, error: h.insertError }),
      maybeSingle: async () => ({ data: null, error: null }),
      then: (resolve: (value: unknown) => void) =>
        resolve({ data: h.templates, error: h.listError }),
    }
    return builder
  }
  return {
    requireRole: async () => ({
      accountId: 'acc-1',
      userId: 'user-1',
      role: 'agent',
      supabase: { from: () => makeBuilder() },
    }),
    toErrorResponse: (err: unknown) => ({
      body: { error: err instanceof Error ? err.message : 'error' },
      status: 500,
    }),
  }
})

import { GET, POST } from './route'

type Res = { status: number; body: Record<string, unknown> }

const URDU_BODY = 'السلام علیکم! آپ کا آرڈر تیار ہے۔'

beforeEach(() => {
  h.templates = []
  h.listError = null
  h.inserted = null
  h.insertError = null
  h.insertArgs = null
})

describe('GET /api/experience/urdu-templates', () => {
  it('lists the account’s drafts', async () => {
    h.templates = [
      { id: 't-1', name: 'order_ready', status: 'draft' },
    ]

    const res = (await GET()) as unknown as Res

    expect(res.status).toBe(200)
    expect(res.body.templates).toHaveLength(1)
  })

  it('returns an empty list (not a 500) when the table is missing', async () => {
    h.listError = {
      code: '42P01',
      message: 'relation "urdu_templates" does not exist',
    }

    const res = (await GET()) as unknown as Res

    expect(res.status).toBe(200)
    expect(res.body.templates).toEqual([])
  })
})

describe('POST /api/experience/urdu-templates', () => {
  it('creates a draft and stores it as draft, never submitted', async () => {
    h.inserted = {
      id: 't-1',
      account_id: 'acc-1',
      name: 'order_ready',
      body: URDU_BODY,
      category: 'utility',
      status: 'draft',
    }

    const res = (await POST(
      new Request('http://t/api/experience/urdu-templates', {
        method: 'POST',
        body: JSON.stringify({ name: 'order_ready', body: URDU_BODY }),
      }),
    )) as unknown as Res

    expect(res.status).toBe(201)
    expect(h.insertArgs).toMatchObject({
      account_id: 'acc-1',
      name: 'order_ready',
      category: 'utility',
      status: 'draft',
    })
  })

  it('rejects a Latin-only body with 400', async () => {
    const res = (await POST(
      new Request('http://t/api/experience/urdu-templates', {
        method: 'POST',
        body: JSON.stringify({
          name: 'order_ready',
          body: 'Hello, your order is ready!',
        }),
      }),
    )) as unknown as Res

    expect(res.status).toBe(400)
    expect(String(res.body.error)).toContain('Urdu script')
    expect(h.insertArgs).toBeNull()
  })

  it('rejects the protected follow-up template name with 400', async () => {
    const res = (await POST(
      new Request('http://t/api/experience/urdu-templates', {
        method: 'POST',
        body: JSON.stringify({
          name: 'ah_vision_followup_reminder',
          body: URDU_BODY,
        }),
      }),
    )) as unknown as Res

    expect(res.status).toBe(400)
    expect(h.insertArgs).toBeNull()
  })

  it('returns 500 (not a silent draft) when the table is missing', async () => {
    h.insertError = {
      code: '42P01',
      message: 'relation "urdu_templates" does not exist',
    }

    const res = (await POST(
      new Request('http://t/api/experience/urdu-templates', {
        method: 'POST',
        body: JSON.stringify({ name: 'order_ready', body: URDU_BODY }),
      }),
    )) as unknown as Res

    expect(res.status).toBe(500)
  })
})
