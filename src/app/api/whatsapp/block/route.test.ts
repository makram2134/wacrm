import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Tests for POST /api/whatsapp/block and /api/whatsapp/unblock.
// The routes call Meta's Block Users API and only set/clear the local
// `contacts.is_blocked` flag when Meta actually blocked/unblocked the
// user — a 200 with the user in `failed_users` (24h rule, 131047) is a
// refusal, not a success.

let callerRole: string = 'admin'
let contactRow: Record<string, unknown> | null = null
let messageRow: Record<string, unknown> | null = null
let conversationRow: Record<string, unknown> | null = null

const CONTACT = {
  id: 'contact-1',
  account_id: 'acct-1',
  phone: '+15551234567',
  wa_user_id: null,
  is_blocked: false,
}

const contactUpdates: Array<Record<string, unknown>> = []
const conversationDeletes: string[] = []
const messageDeletes: string[] = []

function makeSupabaseMock() {
  function builder(table: string) {
    const selectResult = () => {
      switch (table) {
        case 'profiles':
          return { data: { account_id: 'acct-1', account_role: callerRole }, error: null }
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme' }, error: null }
        case 'contacts':
          return { data: contactRow, error: null }
        case 'conversations':
          return { data: conversationRow, error: null }
        case 'messages':
          return { data: messageRow, error: null }
        case 'whatsapp_config':
          return {
            data: {
              id: 'cfg-1',
              account_id: 'acct-1',
              phone_number_id: 'PNID-1',
              access_token: 'enc-token',
            },
            error: null,
          }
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
      contactUpdates.push(payload)
      return b
    })
    b.delete = vi.fn(() => {
      if (table === 'conversations') conversationDeletes.push('x')
      if (table === 'messages') messageDeletes.push('x')
      return b
    })
    b.then = (resolve: (v: unknown) => unknown) => resolve(selectResult())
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

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plaintext-token'),
  encrypt: vi.fn(() => 'enc-token'),
  isLegacyFormat: vi.fn(() => false),
}))

const { blockUsers, unblockUsers } = vi.hoisted(() => ({
  blockUsers: vi.fn(
    async (): Promise<{
      succeeded: string[]
      failed: Array<{ input: string; message: string }>
    }> => ({ succeeded: ['+15551234567'], failed: [] }),
  ),
  unblockUsers: vi.fn(
    async (): Promise<{
      succeeded: string[]
      failed: Array<{ input: string; message: string }>
    }> => ({ succeeded: ['+15551234567'], failed: [] }),
  ),
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  blockUsers,
  unblockUsers,
}))

import { POST as blockPOST } from '@/app/api/whatsapp/block/route'
import { POST as unblockPOST } from '@/app/api/whatsapp/unblock/route'
import { POST as deleteMessagePOST } from '@/app/api/whatsapp/delete-message/route'
import { POST as deleteConversationPOST } from '@/app/api/whatsapp/delete-conversation/route'

function post(route: (req: Request) => Promise<Response>, body: Record<string, unknown>) {
  return route(
    new Request('http://localhost/api/whatsapp/block', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

describe('POST /api/whatsapp/block', () => {
  beforeEach(() => {
    callerRole = 'admin'
    contactRow = { ...CONTACT }
    messageRow = null
    conversationRow = null
    contactUpdates.length = 0
    conversationDeletes.length = 0
    messageDeletes.length = 0
    supabaseMock = makeSupabaseMock()
    blockUsers.mockClear()
    unblockUsers.mockClear()
    blockUsers.mockResolvedValue({ succeeded: ['+15551234567'], failed: [] })
    unblockUsers.mockResolvedValue({ succeeded: ['+15551234567'], failed: [] })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('blocks at Meta and sets is_blocked', async () => {
    const res = await post(blockPOST, { contact_id: 'contact-1' })
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.success).toBe(true)
    expect(blockUsers).toHaveBeenCalledTimes(1)
    expect(blockUsers).toHaveBeenCalledWith(
      expect.objectContaining({ users: ['+15551234567'] }),
    )
    expect(contactUpdates).toEqual([{ is_blocked: true }])
  })

  it('does NOT set the flag when Meta refuses (24h rule)', async () => {
    blockUsers.mockResolvedValue({
      succeeded: [],
      failed: [
        {
          input: '+15551234567',
          message: 'User has not messaged in the last 24 hours.',
        },
      ],
    })

    const res = await post(blockPOST, { contact_id: 'contact-1' })
    const json = await res.json()

    expect(res.status).toBe(400)
    expect(json.error).toContain('24 hours')
    expect(contactUpdates).toEqual([])
  })

  it('is idempotent when already blocked', async () => {
    contactRow = { ...CONTACT, is_blocked: true }
    const res = await post(blockPOST, { contact_id: 'contact-1' })
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.alreadyBlocked).toBe(true)
    expect(blockUsers).not.toHaveBeenCalled()
  })

  it('404s for a contact outside the account', async () => {
    contactRow = null
    const res = await post(blockPOST, { contact_id: 'contact-1' })
    expect(res.status).toBe(404)
    expect(blockUsers).not.toHaveBeenCalled()
  })
})

describe('POST /api/whatsapp/unblock', () => {
  beforeEach(() => {
    callerRole = 'admin'
    contactRow = { ...CONTACT, is_blocked: true }
    contactUpdates.length = 0
    supabaseMock = makeSupabaseMock()
    unblockUsers.mockClear()
    unblockUsers.mockResolvedValue({ succeeded: ['+15551234567'], failed: [] })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('unblocks at Meta and clears is_blocked', async () => {
    const res = await post(unblockPOST, { contact_id: 'contact-1' })
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.success).toBe(true)
    expect(unblockUsers).toHaveBeenCalledTimes(1)
    expect(contactUpdates).toEqual([{ is_blocked: false }])
  })
})

describe('POST /api/whatsapp/delete-message', () => {
  beforeEach(() => {
    callerRole = 'admin'
    messageRow = { id: 'msg-1', conversation_id: 'conv-1' }
    conversationRow = { id: 'conv-1', account_id: 'acct-1' }
    messageDeletes.length = 0
    supabaseMock = makeSupabaseMock()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('deletes the message row', async () => {
    const res = await post(deleteMessagePOST, { message_id: 'msg-1' })
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.success).toBe(true)
    expect(messageDeletes).toHaveLength(1)
  })

  it('404s when the conversation belongs to another account', async () => {
    conversationRow = null
    const res = await post(deleteMessagePOST, { message_id: 'msg-1' })
    expect(res.status).toBe(404)
    expect(messageDeletes).toHaveLength(0)
  })
})

describe('POST /api/whatsapp/delete-conversation', () => {
  beforeEach(() => {
    callerRole = 'admin'
    conversationRow = { id: 'conv-1', account_id: 'acct-1' }
    conversationDeletes.length = 0
    supabaseMock = makeSupabaseMock()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('deletes the conversation row', async () => {
    const res = await post(deleteConversationPOST, { conversation_id: 'conv-1' })
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.success).toBe(true)
    expect(conversationDeletes).toHaveLength(1)
  })

  it('404s for a conversation outside the account', async () => {
    conversationRow = null
    const res = await post(deleteConversationPOST, { conversation_id: 'conv-1' })
    expect(res.status).toBe(404)
    expect(conversationDeletes).toHaveLength(0)
  })
})
