import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Tests for the `contact_id` send path (issue #296): sending an approved
// template to a single contact from the Contact detail view. The route must
// find-or-create the contact's conversation server-side, then run the normal
// send + persistence path — no inbound message required to bootstrap a thread.
// ---------------------------------------------------------------------------

// Records of what the route wrote, so we can assert the right rows landed.
const conversationInserts: Array<Record<string, unknown>> = []
const messageInserts: Array<Record<string, unknown>> = []

// Toggles for the per-test scenario.
let existingConversation: Record<string, unknown> | null = null
let contactRow: Record<string, unknown> | null = null
// The caller's role, as `requireRole` reads it off the profile. Sending
// requires 'agent'; 'viewer' must be refused before anything reaches Meta.
let callerRole: string = 'admin'
// A conversation created during the request becomes retrievable by id —
// the shared send core re-loads the conversation (with its contact) from
// just the id, so the mock must model insert-then-select-by-id.
let createdConversation: Record<string, unknown> | null = null
let conversationCreatedConcurrently: Record<string, unknown> | null = null

// Owner-lockout guard inputs (Part 3): the ai_configs row, active
// message automations, and the Support tag — null/empty by default so
// the guard stays open and the pre-existing tests keep passing.
let aiConfigRow: Record<string, unknown> | null = null
let aiConfigError = false
let automationRows: Array<Record<string, unknown>> = []
let supportTagRow: Record<string, unknown> | null = null
let contactTagCount = 0

const CONTACT = {
  id: 'contact-1',
  account_id: 'acct-1',
  phone: '+15551234567',
}

// Chainable Supabase mock. A fresh builder per `.from()` call tracks whether
// `.insert()` ran so the terminal resolves to the inserted row for creates
// and the canned select row otherwise.
function makeSupabaseMock() {
  function builder(table: string) {
    let didInsert = false

    const selectResult = () => {
      switch (table) {
        case 'profiles':
          return {
            data: { account_id: 'acct-1', account_role: callerRole },
            error: null,
          }
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme' }, error: null }
        case 'contacts':
          return { data: contactRow, error: null }
        case 'conversations':
          // Once created this request, a by-id reload returns it (with
          // its contact); otherwise fall back to the canned existing row.
          return { data: createdConversation ?? existingConversation, error: null }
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
        case 'message_templates':
          return { data: null, error: null }
        case 'ai_configs':
          return {
            data: aiConfigRow,
            error: aiConfigError ? { message: 'db down' } : null,
          }
        case 'automations':
          return { data: automationRows, error: null }
        case 'tags':
          return { data: supportTagRow, error: null }
        case 'contact_tags':
          return { data: [], count: contactTagCount, error: null }
        default:
          return { data: null, error: null }
      }
    }

    const insertResult = () => {
      switch (table) {
        case 'conversations':
          if (conversationCreatedConcurrently) {
            return {
              data: null,
              error: { code: '23505', message: 'duplicate key value' },
            }
          }
          return {
            data: {
              id: 'conv-new',
              account_id: 'acct-1',
              contact_id: 'contact-1',
              contact: CONTACT,
            },
            error: null,
          }
        case 'messages':
          return { data: { id: 'msg-1' }, error: null }
        default:
          return { data: null, error: null }
      }
    }

    const terminal = () =>
      Promise.resolve(didInsert ? insertResult() : selectResult())

    const b: Record<string, unknown> = {}
    const chain = () => b
    for (const m of ['select', 'eq', 'in', 'ilike', 'order', 'limit', 'update', 'delete']) {
      b[m] = vi.fn(chain)
    }
    b.insert = vi.fn((payload: Record<string, unknown>) => {
      didInsert = true
      if (table === 'conversations') {
        conversationInserts.push(payload)
        if (conversationCreatedConcurrently) {
          existingConversation = conversationCreatedConcurrently
          return b
        }
        createdConversation = {
          id: 'conv-new',
          account_id: 'acct-1',
          contact_id: 'contact-1',
          contact: CONTACT,
        }
      }
      if (table === 'messages') messageInserts.push(payload)
      return b
    })
    b.single = vi.fn(terminal)
    b.maybeSingle = vi.fn(terminal)
    b.then = (resolve: (v: unknown) => unknown) =>
      resolve(didInsert ? insertResult() : selectResult())
    return b
  }

  return {
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: { id: 'user-1' } },
        error: null,
      })),
    },
    from: vi.fn((table: string) => builder(table)),
  }
}

let supabaseMock = makeSupabaseMock()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabaseMock),
}))

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: () => {
      const b: Record<string, unknown> = {}
      const chain = () => b
      for (const m of ['update', 'eq', 'select']) b[m] = vi.fn(chain)
      b.then = (resolve: (v: unknown) => unknown) =>
        resolve({ data: null, error: null })
      return b
    },
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plaintext-token'),
  encrypt: vi.fn(() => 'enc-token'),
  isLegacyFormat: vi.fn(() => false),
}))

const { sendTemplateMessage, sendMediaMessage } = vi.hoisted(() => ({
  sendTemplateMessage: vi.fn(async () => ({ messageId: 'wamid-1' })),
  sendMediaMessage: vi.fn(async () => ({ messageId: 'wamid-media' })),
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTemplateMessage,
  sendTextMessage: vi.fn(),
  sendMediaMessage,
}))

import { POST } from './route'

function postContactTemplate(overrides: Record<string, unknown> = {}) {
  return POST(
    new Request('http://localhost/api/whatsapp/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contact_id: 'contact-1',
        message_type: 'template',
        template_name: 'order_update',
        template_language: 'en_US',
        template_message_params: { body: ['Acme', '#1234'] },
        template_params: ['Acme', '#1234'],
        ...overrides,
      }),
    }),
  )
}

describe('POST /api/whatsapp/send — contact_id template path', () => {
  beforeEach(() => {
    conversationInserts.length = 0
    messageInserts.length = 0
    existingConversation = null
    createdConversation = null
    conversationCreatedConcurrently = null
    contactRow = CONTACT
    callerRole = 'admin'
    supabaseMock = makeSupabaseMock()
    sendTemplateMessage.mockClear()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('creates a conversation for a contact with none, then sends the template', async () => {
    const res = await postContactTemplate()
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.success).toBe(true)
    expect(json.whatsapp_message_id).toBe('wamid-1')
    // Speed audit (Worker C): a Meta-delivered send reports persisted.
    expect(json.persisted).toBe(true)

    // A conversation was created for this contact.
    expect(conversationInserts).toHaveLength(1)
    expect(conversationInserts[0]).toMatchObject({
      account_id: 'acct-1',
      contact_id: 'contact-1',
    })

    // The template was sent to the contact's number.
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1)
    const args = (sendTemplateMessage.mock.calls[0] as unknown[])[0] as Record<
      string,
      unknown
    >
    // Meta wants the bare E.164 digits — sanitizePhoneForMeta strips the '+'.
    expect(args.to).toBe('15551234567')
    expect(args.templateName).toBe('order_update')

    // The outbound message was persisted under the new conversation.
    expect(messageInserts).toHaveLength(1)
    expect(messageInserts[0]).toMatchObject({
      conversation_id: 'conv-new',
      content_type: 'template',
      template_name: 'order_update',
      sender_type: 'agent',
    })
  })

  it('reuses an existing conversation instead of creating a duplicate', async () => {
    existingConversation = {
      id: 'conv-existing',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      contact: CONTACT,
    }

    const res = await postContactTemplate()
    expect(res.status).toBe(200)

    expect(conversationInserts).toHaveLength(0)
    expect(messageInserts[0]).toMatchObject({ conversation_id: 'conv-existing' })
  })

  it('reuses the conversation a concurrent request created when the insert hits the unique index', async () => {
    conversationCreatedConcurrently = {
      id: 'conv-raced',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      contact: CONTACT,
    }

    const res = await postContactTemplate()
    expect(res.status).toBe(200)

    expect(conversationInserts).toHaveLength(1)
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1)
    expect(messageInserts[0]).toMatchObject({ conversation_id: 'conv-raced' })
  })

  it('404s when the contact is not in the caller account', async () => {
    contactRow = null

    const res = await postContactTemplate()
    const json = await res.json()

    expect(res.status).toBe(404)
    expect(json.error).toMatch(/contact not found/i)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
  })

  it('400s when neither conversation_id nor contact_id is provided', async () => {
    const res = await POST(
      new Request('http://localhost/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message_type: 'template', template_name: 'x' }),
      }),
    )
    expect(res.status).toBe(400)
  })
})

describe('POST /api/whatsapp/send — role enforcement', () => {
  beforeEach(() => {
    conversationInserts.length = 0
    messageInserts.length = 0
    existingConversation = {
      id: 'conv-existing',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      contact: CONTACT,
    }
    createdConversation = null
    contactRow = CONTACT
    callerRole = 'admin'
    supabaseMock = makeSupabaseMock()
    sendTemplateMessage.mockClear()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('refuses a viewer with 403 and never reaches Meta', async () => {
    // A viewer is read-only (`canSendMessages`). The route used to resolve
    // account_id straight off the profile with no role check: RLS blocked
    // the message INSERT, but the send core calls Meta first, so the
    // customer still received a real WhatsApp message that RLS could not
    // un-send. The gate has to come before any outbound call.
    callerRole = 'viewer'

    const res = await postContactTemplate()

    expect(res.status).toBe(403)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
    expect(messageInserts).toHaveLength(0)
  })

  it('allows an agent through', async () => {
    callerRole = 'agent'

    const res = await postContactTemplate()

    expect(res.status).toBe(200)
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1)
  })
})

describe('POST /api/whatsapp/send — owner lockout while AI is ON (Part 3)', () => {
  // A thread where the bot is effectively ON: account auto-reply on,
  // bot not paused, not pinned, no human owner, no automations.
  const AI_ON_CONV = {
    id: 'conv-existing',
    account_id: 'acct-1',
    contact_id: 'contact-1',
    contact: CONTACT,
    ai_autoreply_disabled: false,
    ai_autoreply_override: false,
    assigned_agent_id: null,
  }

  function postConversation(overrides: Record<string, unknown> = {}) {
    return POST(
      new Request('http://localhost/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversation_id: 'conv-existing',
          message_type: 'template',
          template_name: 'order_update',
          template_language: 'en_US',
          template_message_params: { body: ['Acme', '#1234'] },
          template_params: ['Acme', '#1234'],
          ...overrides,
        }),
      }),
    )
  }

  beforeEach(() => {
    conversationInserts.length = 0
    messageInserts.length = 0
    existingConversation = { ...AI_ON_CONV }
    createdConversation = null
    conversationCreatedConcurrently = null
    contactRow = CONTACT
    callerRole = 'admin'
    aiConfigRow = { is_active: true, auto_reply_enabled: true }
    aiConfigError = false
    automationRows = []
    supportTagRow = null
    contactTagCount = 0
    supabaseMock = makeSupabaseMock()
    sendTemplateMessage.mockClear()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('refuses a text send with 409 while AI is effectively ON and never reaches Meta', async () => {
    const res = await postConversation({
      message_type: 'text',
      content_text: 'hello',
      template_name: undefined,
      template_language: undefined,
      template_message_params: undefined,
      template_params: undefined,
    })
    const json = await res.json()

    expect(res.status).toBe(409)
    expect(json.error).toMatch(/AI is handling this chat/i)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
    expect(messageInserts).toHaveLength(0)
  })

  it('refuses a media send with 409 while AI is ON', async () => {
    const res = await postConversation({
      message_type: 'image',
      media_url: 'https://example.com/photo.jpg',
      content_text: 'look at this',
      template_name: undefined,
      template_language: undefined,
      template_message_params: undefined,
      template_params: undefined,
    })
    expect(res.status).toBe(409)
    expect(messageInserts).toHaveLength(0)
    // Guard-before-work (speed audit, Worker C): the 409 fires before
    // any Meta call or upload — a blocked owner send does no work.
    expect(sendMediaMessage).not.toHaveBeenCalled()
    expect(sendTemplateMessage).not.toHaveBeenCalled()
  })

  it('refuses a template send with 409 while AI is ON', async () => {
    const res = await postConversation()
    const json = await res.json()

    expect(res.status).toBe(409)
    expect(json.error).toMatch(/AI is handling this chat/i)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
    expect(messageInserts).toHaveLength(0)
  })

  it('blocks a pinned-on send even with active message automations', async () => {
    existingConversation = { ...AI_ON_CONV, ai_autoreply_override: true }
    automationRows = [{ id: 'auto-1' }]

    const res = await postConversation()
    expect(res.status).toBe(409)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
  })

  it('allows the send after handoff (ai_autoreply_disabled=true)', async () => {
    existingConversation = { ...AI_ON_CONV, ai_autoreply_disabled: true }

    const res = await postConversation()
    expect(res.status).toBe(200)
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1)
  })

  it('allows the send when account auto-reply is off (no ai_configs row)', async () => {
    aiConfigRow = null

    const res = await postConversation()
    expect(res.status).toBe(200)
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1)
  })

  it('allows the send when a human owns the thread and it is not pinned on', async () => {
    existingConversation = { ...AI_ON_CONV, assigned_agent_id: 'user-1' }

    const res = await postConversation()
    expect(res.status).toBe(200)
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1)
  })

  it('allows the send when active automations stand the bot down (unpinned)', async () => {
    automationRows = [{ id: 'auto-1' }]

    const res = await postConversation()
    expect(res.status).toBe(200)
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1)
  })

  it('fails OPEN when the ai_configs lookup errors (send allowed)', async () => {
    aiConfigError = true

    const res = await postConversation()
    expect(res.status).toBe(200)
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1)
  })
})
