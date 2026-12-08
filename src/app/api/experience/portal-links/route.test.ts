import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  contact: null as Record<string, unknown> | null,
  contactError: null as { code: string; message: string } | null,
  insertArgs: null as Record<string, unknown> | null,
  insertError: null as { code: string; message: string } | null,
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
      insert: (row: Record<string, unknown>) => {
        h.insertArgs = row
        return builder
      },
      maybeSingle: async () => ({ data: h.contact, error: h.contactError }),
      then: (resolve: (value: unknown) => void) =>
        resolve({ error: h.insertError }),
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

import { POST } from './route'

type Res = { status: number; body: Record<string, unknown> }

function post(body: unknown) {
  return POST(
    new Request('http://t/api/experience/portal-links', {
      method: 'POST',
      headers: { origin: 'https://app.test' },
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>
}

beforeEach(() => {
  h.contact = { id: 'contact-1', name: 'Ayesha', phone: '03120000000' }
  h.contactError = null
  h.insertArgs = null
  h.insertError = null
})

describe('POST /api/experience/portal-links', () => {
  it('mints a link for a contact in the caller’s account', async () => {
    const res = await post({ contactId: 'contact-1' })

    expect(res.status).toBe(201)
    expect(String(res.body.url)).toMatch(
      /^https:\/\/app\.test\/portal\/[A-Za-z0-9_-]{43}$/,
    )
    // Only the hash is stored — the plaintext token never lands in
    // the insert, and the row is scoped to this account + contact.
    expect(h.insertArgs).toMatchObject({
      account_id: 'acc-1',
      contact_id: 'contact-1',
    })
    expect(String(h.insertArgs?.token_hash)).toMatch(/^[0-9a-f]{64}$/)
    expect(h.insertArgs).not.toHaveProperty('token')
    expect(res.body.expires_at).toBeTruthy()
  })

  it('returns 404 for a contact outside the caller’s account', async () => {
    h.contact = null

    const res = await post({ contactId: 'contact-9' })

    expect(res.status).toBe(404)
    expect(h.insertArgs).toBeNull()
  })

  it('returns 400 without a contactId', async () => {
    const res = await post({})

    expect(res.status).toBe(400)
    expect(h.insertArgs).toBeNull()
  })
})
