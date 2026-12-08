import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  updated: null as Record<string, unknown> | null,
  updateArgs: null as Record<string, unknown> | null,
  deleted: false,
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
      update: (patch: Record<string, unknown>) => {
        h.updateArgs = patch
        return builder
      },
      delete: () => builder,
      single: async () => ({ data: h.updated, error: null }),
      maybeSingle: async () => ({ data: h.row, error: null }),
      then: (resolve: (value: unknown) => void) => {
        h.deleted = true
        resolve({ error: null })
      },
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

import { DELETE, GET, PATCH } from './route'

type Res = { status: number; body: Record<string, unknown> }

const URDU_BODY = 'السلام علیکم! آپ کا آرڈر تیار ہے۔'

function params(id: string) {
  return { params: Promise.resolve({ id }) }
}

function patchReq(body: Record<string, unknown>) {
  return new Request('http://t/api/experience/urdu-templates/t-1', {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
}

const DRAFT_ROW = {
  id: 't-1',
  account_id: 'acc-1',
  name: 'order_ready',
  body: URDU_BODY,
  category: 'utility',
  status: 'draft',
}

beforeEach(() => {
  h.row = { ...DRAFT_ROW }
  h.updated = null
  h.updateArgs = null
  h.deleted = false
})

describe('GET /api/experience/urdu-templates/[id]', () => {
  it('returns the draft', async () => {
    const res = (await GET(
      new Request('http://t/api/experience/urdu-templates/t-1'),
      params('t-1'),
    )) as unknown as Res

    expect(res.status).toBe(200)
    expect((res.body.template as Record<string, unknown>).name).toBe(
      'order_ready',
    )
  })

  it('returns 404 for an unknown id', async () => {
    h.row = null

    const res = (await GET(
      new Request('http://t/api/experience/urdu-templates/t-1'),
      params('t-1'),
    )) as unknown as Res

    expect(res.status).toBe(404)
  })
})

describe('PATCH /api/experience/urdu-templates/[id]', () => {
  it('edits a draft', async () => {
    h.updated = { ...DRAFT_ROW, body: 'نیا متن' }

    const res = (await PATCH(
      patchReq({ body: 'نیا متن' }),
      params('t-1'),
    )) as unknown as Res

    expect(res.status).toBe(200)
    expect(h.updateArgs).toMatchObject({ body: 'نیا متن' })
  })

  it('refuses to edit a submitted template', async () => {
    h.row = { ...DRAFT_ROW, status: 'submitted' }

    const res = (await PATCH(
      patchReq({ body: 'نیا متن' }),
      params('t-1'),
    )) as unknown as Res

    expect(res.status).toBe(400)
    expect(String(res.body.error)).toContain('only a draft can be edited')
    expect(h.updateArgs).toBeNull()
  })

  it('marks a draft submitted', async () => {
    h.updated = { ...DRAFT_ROW, status: 'submitted' }

    const res = (await PATCH(
      patchReq({ status: 'submitted' }),
      params('t-1'),
    )) as unknown as Res

    expect(res.status).toBe(200)
    expect(h.updateArgs).toMatchObject({ status: 'submitted' })
  })

  it('refuses any other status change', async () => {
    const res = (await PATCH(
      patchReq({ status: 'approved' }),
      params('t-1'),
    )) as unknown as Res

    expect(res.status).toBe(400)
    expect(h.updateArgs).toBeNull()
  })
})

describe('DELETE /api/experience/urdu-templates/[id]', () => {
  it('deletes a draft', async () => {
    const res = (await DELETE(
      new Request('http://t/api/experience/urdu-templates/t-1'),
      params('t-1'),
    )) as unknown as Res

    expect(res.status).toBe(200)
    expect(res.body.deleted).toBe(true)
  })

  it('refuses to delete a submitted template', async () => {
    h.row = { ...DRAFT_ROW, status: 'submitted' }

    const res = (await DELETE(
      new Request('http://t/api/experience/urdu-templates/t-1'),
      params('t-1'),
    )) as unknown as Res

    expect(res.status).toBe(400)
    expect(h.deleted).toBe(false)
  })
})
