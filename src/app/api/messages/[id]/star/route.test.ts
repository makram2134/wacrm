import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Tests for POST /api/messages/[id]/star.
// The route flips `messages.is_starred` after verifying the
// message's conversation belongs to the caller. Until migration
// 072_message_starred.sql is applied the column is absent and the
// UPDATE fails with Postgres 42703 — that must surface as a clear
// 503 naming the migration, not a generic 500.

let callerRole: string = 'agent'
let messageRow: Record<string, unknown> | null = null
let conversationRow: Record<string, unknown> | null = null
let updateError: { code: string; message: string } | null = null

const messageUpdates: Array<Record<string, unknown>> = []

function makeSupabaseMock() {
  function builder(table: string) {
    let updated = false
    const selectResult = () => {
      switch (table) {
        case 'profiles':
          return { data: { account_id: 'acct-1', account_role: callerRole }, error: null }
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme' }, error: null }
        case 'conversations':
          return { data: conversationRow, error: null }
        case 'messages':
          return { data: messageRow, error: null }
        default:
          return { data: null, error: null }
      }
    }
    const b: Record<string, unknown> = {}
    const chain = () => b
    for (const m of ['select', 'eq', 'in', 'order', 'limit', 'single', 'maybeSingle']) {
      b[m] = vi.fn(chain)
    }
    b.update = vi.fn((payload: Record<string, unknown>) => {
      updated = true
      messageUpdates.push(payload)
      return b
    })
    // Selects resolve via the table rows; an update resolves via the
    // injected updateError (null = success), so the 42703 path can
    // be exercised without breaking the lookups that run first.
    b.then = (resolve: (v: unknown) => unknown) =>
      resolve(updated ? { data: null, error: updateError } : selectResult())
    return b
  }
  return {
    auth: {
      getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } }, error: null })),
    },
    from: vi.fn((table: string) => builder(table)),
  }
}

let supabaseMock = makeSupabaseMock()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabaseMock),
}))

import { POST } from '@/app/api/messages/[id]/star/route'

function postStar(body: Record<string, unknown>) {
  return POST(
    new Request('http://localhost/api/messages/msg-1/star', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: 'msg-1' }) },
  )
}

describe('POST /api/messages/[id]/star', () => {
  beforeEach(() => {
    callerRole = 'agent'
    messageRow = { id: 'msg-1', conversation_id: 'conv-1' }
    conversationRow = { id: 'conv-1', account_id: 'acct-1' }
    updateError = null
    messageUpdates.length = 0
    supabaseMock = makeSupabaseMock()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('stars the message', async () => {
    const res = await postStar({ starred: true })
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json).toEqual({ success: true, starred: true })
    expect(messageUpdates).toEqual([{ is_starred: true }])
  })

  it('unstars the message', async () => {
    const res = await postStar({ starred: false })
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json).toEqual({ success: true, starred: false })
    expect(messageUpdates).toEqual([{ is_starred: false }])
  })

  it('400s when starred is not a boolean', async () => {
    const res = await postStar({ starred: 'yes' })
    expect(res.status).toBe(400)
    expect(messageUpdates).toEqual([])
  })

  it('404s for a message that does not exist', async () => {
    messageRow = null
    const res = await postStar({ starred: true })
    expect(res.status).toBe(404)
    expect(messageUpdates).toEqual([])
  })

  it('404s when the conversation belongs to another account', async () => {
    conversationRow = null
    const res = await postStar({ starred: true })
    expect(res.status).toBe(404)
    expect(messageUpdates).toEqual([])
  })

  it('403s for a viewer (agent role required)', async () => {
    callerRole = 'viewer'
    const res = await postStar({ starred: true })
    expect(res.status).toBe(403)
    expect(messageUpdates).toEqual([])
  })

  it('503s with the migration named when is_starred is absent (42703)', async () => {
    updateError = { code: '42703', message: 'column "is_starred" does not exist' }
    const res = await postStar({ starred: true })
    const json = await res.json()

    expect(res.status).toBe(503)
    expect(json.error).toContain('072_message_starred.sql')
  })

  it('500s on other update failures', async () => {
    updateError = { code: '23503', message: 'foreign key violation' }
    const res = await postStar({ starred: true })
    expect(res.status).toBe(500)
  })
})
