import { describe, it, expect, vi, beforeEach } from 'vitest'

// Shared, hoisted state the module mocks close over. Reset per test.
const h = vi.hoisted(() => ({
  runAutomationsForTrigger: vi.fn(),
  resumeAwaitingReply: vi.fn(),
  dispatchInboundToFlows: vi.fn(),
  handleOfferMenu: vi.fn(),
  dispatchInboundToAiReply: vi.fn(),
  markDispatchAttempt: vi.fn(),
  findDispatchAttempt: vi.fn(),
  sendKeywordFallbackIfNoReply: vi.fn(),
  hasBotOrOwnerReplyAfter: vi.fn(),
  hasAutoReplyUsageAfter: vi.fn(),
  isAiOverrideEnabled: vi.fn(),
  maybeAutoPinAiForNewContact: vi.fn(),
  isSupportConversation: vi.fn(),
  dispatchWebhookEvent: vi.fn(),
  applyMessageStatus: vi.fn(),
  sendNewMessagePush: vi.fn(async () => undefined),
  state: {
    // Result the message upsert's .select() resolves to. A genuine insert
    // returns the row; a replayed delivery conflicts and returns [].
    messageUpsertResult: [{ id: 'msg-1' }] as { id: string }[],
    firstInboundUnclaimed: true,
    firstInboundClaims: 0,
    /** Row `lookupInternalIdByMetaId` resolves for a `context.id`. */
    replyContextParent: null as { id: string; created_at?: string } | null,
    conversation: { id: 'conv-1', unread_count: 0, account_id: 'acc-1' },
    upsertCalls: [] as { row: Record<string, unknown>; options: unknown }[],
    rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
    afterCallbacks: [] as (() => Promise<void> | void)[],
    automationStarted: 0,
    automationCompleted: 0,
    /** whatsapp_config.mirror_inbound_media for the matched row (#466). */
    mirrorInboundMedia: true as boolean | undefined,
    /** Objects the inbound-media mirror pushed into chat-media. */
    storageUploads: [] as {
      bucket: string
      path: string
      options: { contentType?: string }
    }[],
    /** Error the next storage upload resolves with, if any. */
    storageUploadError: null as { message: string } | null,
    /** Row `findContactByWaUserId` resolves for a BSUID lookup (#519). */
    contactByWaUserId: null as Record<string, unknown> | null,
    /** Rows inserted into `contacts`. */
    contactInserts: [] as Record<string, unknown>[],
    /** Patches applied to an existing `contacts` row. */
    contactUpdates: [] as Record<string, unknown>[],
    whatsappConfigLookups: [] as { columns: string; value: unknown }[],
    /** broadcast_recipients row the status webhook targets. */
    broadcastRecipient: null as { id: string; status: string } | null,
    /** Patches applied to that broadcast_recipients row. */
    recipientUpdates: [] as Record<string, unknown>[],
    /** Row the Welcome "Baat Krein" greeting's `flow_runs` lookup resolves. */
    flowRunRow: null as { flow_id: string } | null,
  },
}))

vi.mock('next/server', () => ({
  after: (cb: () => Promise<void> | void) => {
    h.state.afterCallbacks.push(cb)
  },
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({ body, init }),
  },
}))

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from(table: string) {
      switch (table) {
        case 'whatsapp_config':
          return {
            select: (columns: string) => ({
              eq: (_column: string, value: unknown) => {
                h.state.whatsappConfigLookups.push({ columns, value })
                return Promise.resolve({
                  data: [
                    {
                      account_id: 'acc-1',
                      user_id: 'user-1',
                      access_token: 'enc',
                      mirror_inbound_media: h.state.mirrorInboundMedia,
                    },
                  ],
                  error: null,
                })
              },
            }),
          }
        case 'conversations':
          // findOrCreateConversation: select().eq().eq().order().limit()
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  order: () => ({
                    limit: () =>
                      Promise.resolve({
                        data: [h.state.conversation],
                        error: null,
                      }),
                  }),
                }),
              }),
            }),
            update: () => ({
              eq: () => ({
                is: () => ({
                  select: () => {
                    h.state.firstInboundClaims++
                    const won = h.state.firstInboundUnclaimed
                    h.state.firstInboundUnclaimed = false
                    return Promise.resolve({
                      data: won ? [{ id: 'conv-1' }] : [],
                      error: null,
                    })
                  },
                }),
              }),
            }),
          }
        case 'broadcast_recipients':
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  order: () => ({
                    limit: () =>
                      Promise.resolve({ data: [], error: null }),
                  }),
                }),
              }),
            }),
            update: (patch: Record<string, unknown>) => ({
              eq: () => ({
                in: (_column: string, allowed: string[]) => ({
                  select: () => {
                    const row = h.state.broadcastRecipient
                    const matches = !!row && allowed.includes(row.status)
                    if (matches) h.state.recipientUpdates.push(patch)
                    return Promise.resolve({
                      data: matches ? [{ id: row!.id }] : [],
                      error: null,
                    })
                  },
                }),
              }),
            }),
          }
        case 'contacts':
          // Three chains land here, all from findOrCreateContact:
          //   findContactByWaUserId: select('*').eq().eq().maybeSingle()
          //   identity backfill:     update().eq().select().maybeSingle()
          //   create:                insert().select().single()
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: () =>
                    Promise.resolve({
                      data: h.state.contactByWaUserId,
                      error: null,
                    }),
                }),
              }),
            }),
            update: (patch: Record<string, unknown>) => {
              h.state.contactUpdates.push(patch)
              return {
                eq: () => ({
                  select: () => ({
                    maybeSingle: () =>
                      Promise.resolve({ data: null, error: null }),
                  }),
                }),
              }
            },
            insert: (row: Record<string, unknown>) => {
              h.state.contactInserts.push(row)
              return {
                select: () => ({
                  single: () =>
                    Promise.resolve({
                      data: { id: 'contact-new', ...row },
                      error: null,
                    }),
                }),
              }
            },
          }
        case 'messages':
          return {
            // lookupInternalIdByMetaId: select('id').eq().eq().maybeSingle()
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: () =>
                    Promise.resolve({
                      data: h.state.replyContextParent,
                      error: null,
                    }),
                }),
              }),
            }),
            // Idempotent insert: upsert(...).select('id')
            upsert: (row: Record<string, unknown>, options: unknown) => {
              h.state.upsertCalls.push({ row, options })
              return {
                select: () =>
                  Promise.resolve({
                    data: h.state.messageUpsertResult,
                    error: null,
                  }),
              }
            },
          }
        case 'flow_runs':
          // Welcome "Baat Krein" greeting: the webhook reads the
          // completed run's flow back — select('flow_id')
          // .eq('id', flow_run_id).maybeSingle().
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: () =>
                  Promise.resolve({ data: h.state.flowRunRow, error: null }),
              }),
            }),
          }
        default:
          throw new Error(`unexpected table: ${table}`)
      }
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      h.state.rpcCalls.push({ name, args })
      return Promise.resolve({ data: null, error: null })
    },
    // Service-role Storage, used by the inbound-media mirror (#466).
    storage: {
      from(bucket: string) {
        return {
          upload: (
            path: string,
            _body: unknown,
            options: { contentType?: string },
          ) => {
            h.state.storageUploads.push({ bucket, path, options })
            return Promise.resolve({ error: h.state.storageUploadError })
          },
          getPublicUrl: (path: string) => ({
            data: { publicUrl: `https://cdn.test/${bucket}/${path}` },
          }),
        }
      },
    },
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'plain-token',
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  getMediaUrl: vi.fn(),
  downloadMedia: vi.fn(),
}))
vi.mock('@/lib/contacts/dedupe', () => ({
  findExistingContact: vi.fn(async () => ({
    id: 'contact-1',
    name: 'Ada',
    phone: '15551230000',
  })),
  isUniqueViolation: () => false,
}))

vi.mock('@/lib/whatsapp/webhook-signature', () => ({
  verifyMetaWebhookSignature: () => true,
}))
vi.mock('@/lib/whatsapp/template-webhook', () => ({
  isTemplateWebhookField: (field: string) =>
    field.startsWith('message_template_'),
  handleTemplateWebhookChange: vi.fn(),
}))
vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: h.runAutomationsForTrigger,
  resumeAwaitingReply: h.resumeAwaitingReply,
}))
vi.mock('@/lib/flows/engine', () => ({
  dispatchInboundToFlows: h.dispatchInboundToFlows,
}))
vi.mock('@/lib/marketing/offer-menu', () => ({
  handleOfferMenu: h.handleOfferMenu,
  isOfferMenuInput: (id: string | null, text: string | null) =>
    id === 'Order Now' ||
    id === 'See Prices' ||
    (typeof id === 'string' && id.startsWith('ah_offer:')) ||
    ['order now', 'see prices'].includes((text ?? '').trim().toLowerCase()),
}))
vi.mock('@/lib/ai/auto-reply', () => ({
  dispatchInboundToAiReply: h.dispatchInboundToAiReply,
  isAiOverrideEnabled: h.isAiOverrideEnabled,
}))
vi.mock('@/lib/ai/dispatch-marker', () => ({
  markDispatchAttempt: h.markDispatchAttempt,
  findDispatchAttempt: h.findDispatchAttempt,
}))
vi.mock('@/lib/ai/keyword-fallback', () => ({
  sendKeywordFallbackIfNoReply: h.sendKeywordFallbackIfNoReply,
  hasBotOrOwnerReplyAfter: h.hasBotOrOwnerReplyAfter,
  hasAutoReplyUsageAfter: h.hasAutoReplyUsageAfter,
}))
vi.mock('@/lib/ai/auto-pin', () => ({
  maybeAutoPinAiForNewContact: h.maybeAutoPinAiForNewContact,
}))
vi.mock('@/lib/ai/support', () => ({
  isSupportConversation: h.isSupportConversation,
}))
vi.mock('@/lib/webhooks/deliver', () => ({
  dispatchWebhookEvent: h.dispatchWebhookEvent,
}))
vi.mock('@/lib/whatsapp/message-status-sync', () => ({
  applyMessageStatus: h.applyMessageStatus,
}))
vi.mock('@/lib/push/send-push', () => ({
  sendNewMessagePush: h.sendNewMessagePush,
}))

import {
  POST,
  INBOUND_PUSH_WAIT_MS,
  WELCOME_FLOW_ID,
  NEUTRAL_WELCOME_GREETING,
} from './route'
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api'
import { findExistingContact } from '@/lib/contacts/dedupe'
import { handleTemplateWebhookChange } from '@/lib/whatsapp/template-webhook'
import { MAX_WEBHOOK_BODY_BYTES } from '@/lib/whatsapp/webhook-body'

const mockGetMediaUrl = vi.mocked(getMediaUrl)
const mockDownloadMedia = vi.mocked(downloadMedia)
const mockFindExistingContact = vi.mocked(findExistingContact)

const TEXT_MESSAGE = {
  id: 'wamid.TEST1',
  from: '15551230000',
  timestamp: '1700000000',
  type: 'text',
  text: { body: 'hello' },
}

const LEGACY_CONTACTS = [{ wa_id: '15551230000', profile: { name: 'Ada' } }]

function signedPost(body: BodyInit) {
  return new Request('http://localhost/api/whatsapp/webhook', {
    method: 'POST',
    headers: { 'x-hub-signature-256': 'sha256=stub' },
    body,
  })
}

function inboundRequest(
  message: Record<string, unknown> = TEXT_MESSAGE,
  contacts: Record<string, unknown>[] = LEGACY_CONTACTS,
) {
  const body = {
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: 'pn-1' },
              contacts,
              messages: [message],
            },
          },
        ],
      },
    ],
  }
  return signedPost(JSON.stringify(body))
}

async function runWebhook(
  message?: Record<string, unknown>,
  contacts?: Record<string, unknown>[],
) {
  const res = await POST(inboundRequest(message, contacts))
  // Drain the after() callback exactly as the runtime would.
  for (const cb of h.state.afterCallbacks) await cb()
  return res
}

/** A message-status webhook (sent / delivered / read / failed). */
async function runStatusWebhook(status: Record<string, unknown>) {
  const body = {
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: 'pn-1' },
              statuses: [status],
            },
          },
        ],
      },
    ],
  }
  const res = await POST(signedPost(JSON.stringify(body)))
  for (const cb of h.state.afterCallbacks) await cb()
  return res
}

beforeEach(() => {
  vi.clearAllMocks()
  h.state.messageUpsertResult = [{ id: 'msg-1' }]
  h.state.firstInboundUnclaimed = true
  h.state.firstInboundClaims = 0
  h.state.replyContextParent = null
  h.state.conversation = { id: 'conv-1', unread_count: 0, account_id: 'acc-1' }
  h.state.upsertCalls = []
  h.state.rpcCalls = []
  h.state.afterCallbacks = []
  h.state.automationStarted = 0
  h.state.automationCompleted = 0
  h.state.mirrorInboundMedia = true
  h.state.storageUploads = []
  h.state.storageUploadError = null
  h.state.contactByWaUserId = null
  h.state.contactInserts = []
  h.state.contactUpdates = []
  h.state.whatsappConfigLookups = []
  h.state.broadcastRecipient = null
  h.state.recipientUpdates = []
  h.state.flowRunRow = null
  mockFindExistingContact.mockResolvedValue({
    id: 'contact-1',
    name: 'Ada',
    phone: '15551230000',
  })
  mockGetMediaUrl.mockResolvedValue({
    url: 'https://lookaside.fbsbx.com/whatsapp/abc',
    mimeType: 'image/jpeg',
    fileSize: 2048,
  })
  mockDownloadMedia.mockResolvedValue({
    buffer: Buffer.alloc(2048),
    contentType: 'image/jpeg',
  })
  h.dispatchInboundToFlows.mockResolvedValue({ consumed: false })
  h.handleOfferMenu.mockResolvedValue({ consumed: false })
  h.resumeAwaitingReply.mockResolvedValue(false)
  h.dispatchInboundToAiReply.mockResolvedValue(undefined)
  h.markDispatchAttempt.mockResolvedValue(undefined)
  h.findDispatchAttempt.mockResolvedValue(null)
  h.sendKeywordFallbackIfNoReply.mockResolvedValue('skipped')
  h.hasBotOrOwnerReplyAfter.mockResolvedValue(false)
  h.hasAutoReplyUsageAfter.mockResolvedValue(false)
  h.isAiOverrideEnabled.mockResolvedValue(false)
  h.maybeAutoPinAiForNewContact.mockResolvedValue(false)
  h.isSupportConversation.mockResolvedValue(false)
  h.dispatchWebhookEvent.mockResolvedValue(undefined)
  h.applyMessageStatus.mockResolvedValue([])
  h.sendNewMessagePush.mockResolvedValue(undefined)
  h.runAutomationsForTrigger.mockImplementation(() => {
    h.state.automationStarted++
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        h.state.automationCompleted++
        resolve()
      }, 0)
    })
  })
})

describe('inbound webhook: idempotent insert (#367)', () => {
  it('a genuine first delivery persists once and fans out downstream', async () => {
    await runWebhook()

    // Inserted via upsert with the (conversation_id, message_id) conflict
    // target — not a bare insert.
    expect(h.state.upsertCalls).toHaveLength(1)
    expect(h.state.upsertCalls[0].options).toMatchObject({
      onConflict: 'conversation_id,message_id',
      ignoreDuplicates: true,
    })
    // Downstream side effects ran exactly once.
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.dispatchInboundToFlows).toHaveBeenCalledTimes(1)
    expect(h.dispatchWebhookEvent).toHaveBeenCalledTimes(1)
  })

  it('a replayed delivery is a no-op: no unread bump, no fan-out', async () => {
    // Upsert hits the unique index and returns no row.
    h.state.messageUpsertResult = []

    await runWebhook()

    expect(h.state.upsertCalls).toHaveLength(1)
    // None of the downstream side effects fire on a replay.
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.dispatchInboundToFlows).not.toHaveBeenCalled()
    expect(h.runAutomationsForTrigger).not.toHaveBeenCalled()
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
    expect(h.dispatchWebhookEvent).not.toHaveBeenCalled()
  })
})

describe('inbound webhook: dispatch safety net (2026-12-10)', () => {
  // A replayed delivery whose first attempt died after the insert:
  // the existing row is recent and nobody replied yet.
  function undispatchedReplay() {
    h.state.messageUpsertResult = []
    h.state.replyContextParent = {
      id: 'msg-1',
      created_at: new Date().toISOString(),
    }
  }

  it('marks the dispatch attempt on a genuine first delivery', async () => {
    await runWebhook()

    expect(h.markDispatchAttempt).toHaveBeenCalledTimes(1)
    expect(h.markDispatchAttempt).toHaveBeenCalledWith(expect.anything(), {
      accountId: 'acc-1',
      conversationId: 'conv-1',
      messageId: 'msg-1',
      metaMessageId: 'wamid.TEST1',
    })
  })

  it('a run_error from flows still reaches the AI (fail-open)', async () => {
    h.dispatchInboundToFlows.mockResolvedValue({
      consumed: false,
      outcome: 'run_error',
    })

    await runWebhook()

    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
    // And the last-resort fallback runs after the invoked dispatch.
    expect(h.sendKeywordFallbackIfNoReply).toHaveBeenCalledTimes(1)
  })

  it('the keyword fallback does NOT run when a flow consumed the message', async () => {
    h.dispatchInboundToFlows.mockResolvedValue({ consumed: true })

    await runWebhook()

    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
    expect(h.sendKeywordFallbackIfNoReply).not.toHaveBeenCalled()
  })

  it('a duplicate retry with no dispatch evidence re-processes once, skipping already-done side effects', async () => {
    undispatchedReplay()

    await runWebhook()

    // The dispatch pipeline re-ran exactly once…
    expect(h.dispatchInboundToFlows).toHaveBeenCalledTimes(1)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
    expect(h.sendKeywordFallbackIfNoReply).toHaveBeenCalledTimes(1)
    // …but the already-done side effects did not: no unread bump,
    // no owner push, no public webhook fan-out.
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.sendNewMessagePush).not.toHaveBeenCalled()
    expect(h.dispatchWebhookEvent).not.toHaveBeenCalled()
    // The retry writes its own dispatch marker.
    expect(h.markDispatchAttempt).toHaveBeenCalledTimes(1)
  })

  it('a duplicate retry never double-sends: a bot reply already exists', async () => {
    undispatchedReplay()
    h.hasBotOrOwnerReplyAfter.mockResolvedValue(true)

    await runWebhook()

    expect(h.dispatchInboundToFlows).not.toHaveBeenCalled()
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
    expect(h.sendKeywordFallbackIfNoReply).not.toHaveBeenCalled()
  })

  it('a duplicate retry waits when the first delivery may still be in flight', async () => {
    undispatchedReplay()
    h.findDispatchAttempt.mockResolvedValue({
      attemptedAt: new Date().toISOString(),
    })

    await runWebhook()

    expect(h.dispatchInboundToFlows).not.toHaveBeenCalled()
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('a duplicate retry re-processes when the marker is stale (first delivery died)', async () => {
    undispatchedReplay()
    h.findDispatchAttempt.mockResolvedValue({
      attemptedAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    })

    await runWebhook()

    expect(h.dispatchInboundToFlows).toHaveBeenCalledTimes(1)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
  })

  it('a duplicate retry ignores a message older than 2 hours', async () => {
    h.state.messageUpsertResult = []
    h.state.replyContextParent = {
      id: 'msg-1',
      created_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    }

    await runWebhook()

    expect(h.dispatchInboundToFlows).not.toHaveBeenCalled()
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })
})

describe('inbound webhook: atomic unread bump (#369)', () => {
  it('increments unread through the DB-side RPC, not a read-modify-write', async () => {
    await runWebhook()

    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.state.rpcCalls[0]).toMatchObject({
      name: 'bump_conversation_on_inbound',
      args: { p_conversation_id: 'conv-1' },
    })
  })
})

describe('inbound webhook: template quick-reply buttons (#478)', () => {
  // A customer tapping a QUICK_REPLY button on a broadcast template.
  // `context.id` points at the template message we sent — which the
  // broadcast path never wrote to `messages`, so the parent lookup
  // legitimately misses and the reply is stored unquoted.
  const templateButtonTap = {
    id: 'wamid.BTN1',
    from: '15551230000',
    timestamp: '1700000000',
    type: 'button',
    button: { text: 'Yes, interested', payload: 'YES_INTERESTED' },
    context: { id: 'wamid.BROADCAST1' },
  }

  it('stores the tap as an interactive reply, not an unsupported message', async () => {
    await runWebhook(templateButtonTap)

    expect(h.state.upsertCalls).toHaveLength(1)
    expect(h.state.upsertCalls[0].row).toMatchObject({
      content_type: 'interactive',
      content_text: 'Yes, interested',
      interactive_reply_id: 'YES_INTERESTED',
      reply_to_message_id: null,
    })
  })

  it('routes the tap to flows and fires the interactive_reply trigger', async () => {
    await runWebhook(templateButtonTap)

    expect(h.dispatchInboundToFlows).toHaveBeenCalledWith(
      expect.objectContaining({
        message: {
          kind: 'interactive_reply',
          reply_id: 'YES_INTERESTED',
          reply_title: 'Yes, interested',
          meta_message_id: 'wamid.BTN1',
        },
      }),
    )
    const triggers = h.runAutomationsForTrigger.mock.calls.map(
      (call) => (call[0] as { triggerType: string }).triggerType,
    )
    expect(triggers).toContain('interactive_reply')
    // The AI auto-reply must stay out of it — a button tap is not a
    // free-text question.
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it.each(['Order Now', 'See Prices'])(
    'offer menu consumes the %s tap exactly once (no flow/automation/AI double-reply)',
    async (title) => {
      h.handleOfferMenu.mockResolvedValue({ consumed: true })

      await runWebhook({
        ...templateButtonTap,
        id: `wamid.${title.replace(' ', '')}`,
        button: { text: title },
      })

      expect(h.handleOfferMenu).toHaveBeenCalledTimes(1)
      expect(h.handleOfferMenu).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: 'acc-1',
          contactId: 'contact-1',
          conversationId: 'conv-1',
          interactiveReplyId: title,
          text: title,
        }),
      )
      // Offer menu wins: no flow dispatch, no content automations,
      // no AI. Relationship triggers still fire (new-lead
      // tag/assign is not a customer-facing reply).
      expect(h.dispatchInboundToFlows).not.toHaveBeenCalled()
      const triggers = h.runAutomationsForTrigger.mock.calls.map(
        (call) => (call[0] as { triggerType: string }).triggerType,
      )
      expect(triggers).not.toContain('interactive_reply')
      expect(triggers).not.toContain('keyword_match')
      expect(triggers).not.toContain('new_message_received')
      expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
    },
  )

  it('falls back to the label when the template button carries no payload', async () => {
    await runWebhook({
      ...templateButtonTap,
      button: { text: 'Track my order' },
    })

    expect(h.state.upsertCalls[0].row).toMatchObject({
      content_type: 'interactive',
      content_text: 'Track my order',
      interactive_reply_id: 'Track my order',
    })
  })
})

describe('inbound webhook: unsupported messages keep Meta’s reason', () => {
  // Meta sends `type: 'unsupported'` with no content and an `errors[0]`
  // saying why — the only account of what the customer sent, since there
  // is no endpoint to fetch the original afterwards.
  const unsupported = {
    id: 'wamid.UNSUP1',
    from: '15551230000',
    timestamp: '1700000000',
    type: 'unsupported',
    errors: [
      {
        code: 131051,
        title: 'Unsupported message type',
        message: 'Message type is not currently supported.',
        error_data: { details: 'Message type is not currently supported.' },
      },
    ],
  }

  it('stores the reason in the text and in the error columns', async () => {
    await runWebhook(unsupported)

    expect(h.state.upsertCalls[0].row).toMatchObject({
      content_text:
        '[Unsupported message type: unsupported — Message type is not currently supported.]',
      error_code: 131051,
      error_title: 'Unsupported message type',
      error_details: 'Message type is not currently supported.',
      // Inbound rows stay 'delivered' so the thread's delivery-failure
      // banner — which gates on status 'failed' — is not triggered.
      status: 'delivered',
    })
  })

  it('falls back to the bare placeholder when Meta sends no errors', async () => {
    await runWebhook({ ...unsupported, errors: undefined })

    expect(h.state.upsertCalls[0].row).toMatchObject({
      content_text: '[Unsupported message type: unsupported]',
      error_code: null,
      error_title: null,
      error_details: null,
    })
  })

  it('leaves the error columns null for an ordinary text message', async () => {
    await runWebhook()

    expect(h.state.upsertCalls[0].row).toMatchObject({
      error_code: null,
      error_title: null,
      error_details: null,
    })
  })
})

describe('inbound webhook: inbound media is mirrored (#466)', () => {
  const IMAGE_MESSAGE = {
    id: 'wamid.IMG1',
    from: '15551230000',
    timestamp: '1700000000',
    type: 'image',
    image: { id: '1234567890123456', mime_type: 'image/jpeg', caption: 'hi' },
  }

  it('stores a durable bucket URL instead of the expiring proxy path', async () => {
    await runWebhook(IMAGE_MESSAGE)

    expect(h.state.storageUploads).toHaveLength(1)
    expect(h.state.storageUploads[0].bucket).toBe('chat-media')
    expect(h.state.storageUploads[0].path).toBe(
      'account-acc-1/inbound/1234567890123456-image-1700000000.jpg',
    )
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url:
        'https://cdn.test/chat-media/account-acc-1/inbound/1234567890123456-image-1700000000.jpg',
      // Meta's MIME type used to be discarded outright (`void mediaType`).
      media_type: 'image/jpeg',
    })
  })

  it('falls back to the proxy URL when the upload is refused', async () => {
    h.state.storageUploadError = { message: 'mime type not supported' }

    await runWebhook(IMAGE_MESSAGE)

    // The message still lands, and it still lands with a usable URL —
    // the mirror failing must never cost us the message.
    expect(h.state.upsertCalls).toHaveLength(1)
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/1234567890123456',
      media_type: 'image/jpeg',
    })
  })

  it('falls back to the proxy URL when the download from Meta throws', async () => {
    mockDownloadMedia.mockRejectedValueOnce(new Error('Media download failed: 404'))

    await runWebhook(IMAGE_MESSAGE)

    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/1234567890123456',
    })
  })

  it('skips media larger than the bucket accepts, without downloading it', async () => {
    mockGetMediaUrl.mockResolvedValue({
      url: 'https://lookaside.fbsbx.com/whatsapp/big',
      mimeType: 'application/pdf',
      fileSize: 40 * 1024 * 1024,
    })

    await runWebhook({
      id: 'wamid.DOC1',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'document',
      document: {
        id: '999',
        mime_type: 'application/pdf',
        filename: 'huge.pdf',
      },
    })

    expect(mockDownloadMedia).not.toHaveBeenCalled()
    expect(h.state.storageUploads).toHaveLength(0)
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/999',
      media_type: 'application/pdf',
    })
  })

  it("names the object after a document's own filename", async () => {
    mockGetMediaUrl.mockResolvedValue({
      url: 'https://lookaside.fbsbx.com/whatsapp/doc',
      mimeType: 'application/pdf',
      fileSize: 4096,
    })
    mockDownloadMedia.mockResolvedValue({
      buffer: Buffer.alloc(4096),
      contentType: 'application/pdf',
    })

    await runWebhook({
      id: 'wamid.DOC2',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'document',
      document: {
        id: '1234567890123456',
        mime_type: 'application/pdf',
        filename: 'invoice.pdf',
        caption: 'have a look',
      },
    })

    expect(h.state.storageUploads[0].path).toBe(
      'account-acc-1/inbound/1234567890123456-invoice.pdf',
    )
  })

  it('does not mirror when the account has opted out', async () => {
    h.state.mirrorInboundMedia = false

    await runWebhook(IMAGE_MESSAGE)

    expect(mockDownloadMedia).not.toHaveBeenCalled()
    expect(h.state.storageUploads).toHaveLength(0)
    expect(h.state.upsertCalls[0].row).toMatchObject({
      media_url: '/api/whatsapp/media/1234567890123456',
      // Still recorded — the MIME type costs nothing and makes the
      // download name right even for proxied media.
      media_type: 'image/jpeg',
    })
  })

  it('mirrors when the column is absent, e.g. a row read before migration 039', async () => {
    h.state.mirrorInboundMedia = undefined

    await runWebhook(IMAGE_MESSAGE)

    expect(h.state.storageUploads).toHaveLength(1)
  })

  it('leaves text messages alone', async () => {
    await runWebhook()

    expect(mockGetMediaUrl).not.toHaveBeenCalled()
    expect(h.state.storageUploads).toHaveLength(0)
    expect(h.state.upsertCalls[0].row).toMatchObject({ media_type: null })
  })
})

describe('inbound webhook: after() awaits automations (#368)', () => {
  it('every triggered automation settles before the after() callback resolves', async () => {
    await runWebhook()

    // first_inbound_message + new_message_received + keyword_match.
    expect(h.state.automationStarted).toBe(3)
    // If the dispatches were fire-and-forget, completed would still be 0
    // here — the callback would have resolved before the timers fired.
    expect(h.state.automationCompleted).toBe(3)
  })
})

describe('inbound webhook: owner push never gates the AI reply', () => {
  it('pins the owner-push wait bound at 8 seconds (speed audit, Worker C)', () => {
    // A hung Firebase call has no client-side timeout; the Promise.race
    // in the webhook is the only bound. If this number moves, the
    // hung-FCM test below must still pass with the new value.
    expect(INBOUND_PUSH_WAIT_MS).toBe(8000)
  })

  it('a hung FCM send is abandoned after INBOUND_PUSH_WAIT_MS and the AI reply still dispatches', async () => {
    // The push goes to the owner's phone; the customer's reply must
    // never wait on it. A send that never settles (hung Firebase
    // call, no client-side timeout) used to stall the whole inbound
    // path until the route's maxDuration.
    h.sendNewMessagePush.mockImplementation(() => new Promise(() => {}))
    vi.useFakeTimers()
    try {
      const done = runWebhook()
      await vi.advanceTimersByTimeAsync(INBOUND_PUSH_WAIT_MS)
      // The automations below the push schedule their own 0 ms
      // timers only once the race resolves — drain those too, or
      // the after() callback never settles.
      await vi.runAllTimersAsync()
      await done
    } finally {
      h.sendNewMessagePush.mockResolvedValue(undefined)
      vi.useRealTimers()
    }

    expect(h.sendNewMessagePush).toHaveBeenCalledTimes(1)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
  })

  it('a fast push still completes before the AI reply dispatches', async () => {
    await runWebhook()

    expect(h.sendNewMessagePush).toHaveBeenCalledTimes(1)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
  })
})

describe('inbound webhook: pinned-on chats suppress content triggers', () => {
  it('does not fire new_message_received / keyword_match while the AI toggle is pinned on', async () => {
    // The 2026-12-07 bug: a [[HANDOFF]] cleared the pin, so later
    // inbounds hit the content automations — the Off-Hours Away Reply
    // fired twice next to the bot. While the pin holds, only the
    // relationship trigger (first_inbound_message) may fire.
    h.isAiOverrideEnabled.mockResolvedValue(true)
    await runWebhook()

    const triggers = h.runAutomationsForTrigger.mock.calls.map(
      (call) => (call[0] as { triggerType: string }).triggerType,
    )
    expect(triggers).toEqual(['first_inbound_message'])
    expect(triggers).not.toContain('new_message_received')
    expect(triggers).not.toContain('keyword_match')
    // The AI dispatcher still gets the message.
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
  })

  it('fires the content triggers again once the pin is gone', async () => {
    h.isAiOverrideEnabled.mockResolvedValue(false)
    await runWebhook()

    const triggers = h.runAutomationsForTrigger.mock.calls.map(
      (call) => (call[0] as { triggerType: string }).triggerType,
    )
    expect(triggers).toContain('new_message_received')
    expect(triggers).toContain('keyword_match')
  })
})

describe('inbound webhook: auto-ON chatbot for new contacts', () => {
  it('pins AI on the first-ever inbound and answers it even though the Welcome Flow consumed it', async () => {
    // The Welcome Flow (image + voice + list) consumes the first
    // message, which used to skip the AI dispatch entirely — the bot
    // would only start from the customer's second message. With the
    // auto-pin, the first message gets the welcome pack AND the AI
    // reply after it.
    h.dispatchInboundToFlows.mockResolvedValue({ consumed: true })
    h.maybeAutoPinAiForNewContact.mockResolvedValue(true)
    // In production the pin is visible to the override lookup below.
    h.isAiOverrideEnabled.mockResolvedValue(true)
    await runWebhook()

    expect(h.maybeAutoPinAiForNewContact).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      'conv-1',
    )
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
  })

  it('does not answer a flow-consumed first message when the auto-pin did not happen', async () => {
    // Master switch off / AI off / thread paused: the pin helper
    // returns false and the old "flows win" rule stands.
    h.dispatchInboundToFlows.mockResolvedValue({ consumed: true })
    h.maybeAutoPinAiForNewContact.mockResolvedValue(false)
    await runWebhook()

    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('never tries to auto-pin an existing contact messaging again', async () => {
    // Not the first inbound: the helper must not even run, so a
    // contact the user took over can never be re-pinned by messaging.
    h.state.firstInboundUnclaimed = false
    await runWebhook()

    expect(h.maybeAutoPinAiForNewContact).not.toHaveBeenCalled()
  })

  it('still answers a first message the flow did not consume, without an auto-pin', async () => {
    h.dispatchInboundToFlows.mockResolvedValue({ consumed: false })
    h.maybeAutoPinAiForNewContact.mockResolvedValue(false)
    await runWebhook()

    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
  })
})

describe('inbound webhook: website order as the first message', () => {
  // The store's exact prefilled text (same fixture as
  // src/lib/ai/website-order.test.ts).
  const WEBSITE_ORDER_MESSAGE = {
    id: 'wamid.ORDER1',
    from: '15551230000',
    timestamp: '1700000000',
    type: 'text',
    text: {
      body: [
        'NEW ORDER – AH VISION',
        '----------------------',
        'Service: TikTok USA Real 1k Likes',
        'Guarantee: Lifetime Guaranteed',
        'Quantity: 1k (1 x 1k)',
        'Rate: PKR 950 / 1k',
        'Total: PKR 950',
        '----------------------',
        'Please confirm my order. Thank you!',
      ].join('\n'),
    },
  }

  it('a first-message website order reaches the AI dispatcher even though the Welcome Flow consumed it', async () => {
    // The Welcome Flow consumes the first message, and the auto-pin
    // lets the AI dispatcher run on it anyway (see the auto-ON
    // describe above). The dispatcher is invoked with the Meta
    // wamid — the value the website-order hook records and dedupes
    // on — so the order reply follows the welcome pack instead of
    // being swallowed by the flow. The deterministic order reply
    // itself is proven at the dispatcher level
    // (auto-reply-website-order.test.ts); this test proves the hook
    // is reached for a flow-consumed first message.
    h.dispatchInboundToFlows.mockResolvedValue({ consumed: true })
    h.maybeAutoPinAiForNewContact.mockResolvedValue(true)
    h.isAiOverrideEnabled.mockResolvedValue(true)
    await runWebhook(WEBSITE_ORDER_MESSAGE)

    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledWith(
      expect.objectContaining({ inboundMessageId: 'wamid.ORDER1' }),
    )
  })

  it('a duplicate website-order delivery never double-sends: a bot reply already exists', async () => {
    // Meta redelivery after the order reply already went out: the
    // duplicate-retry gate sees the bot reply and never re-invokes
    // the dispatcher — one reply total. The one-order half is the
    // recordWebsiteOrder audit_log marker (dispatcher tests).
    h.state.messageUpsertResult = []
    h.state.replyContextParent = {
      id: 'msg-1',
      created_at: new Date().toISOString(),
    }
    h.hasBotOrOwnerReplyAfter.mockResolvedValue(true)
    await runWebhook(WEBSITE_ORDER_MESSAGE)

    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
    expect(h.sendKeywordFallbackIfNoReply).not.toHaveBeenCalled()
  })
})

describe('inbound webhook: voice notes reach the AI', () => {
  const VOICE_MESSAGE = {
    id: 'wamid.VOICE1',
    from: '15551230000',
    timestamp: '1700000000',
    type: 'audio',
    audio: { id: 'media-voice-1', mime_type: 'audio/ogg; codecs=opus' },
  }

  it('dispatches the AI auto-reply for a voice note (no text)', async () => {
    // Regression 2026-12-08: the dispatch gate required non-empty
    // inbound text, so voice notes never reached the AI layer at all
    // — the transcription added in the auto-reply never ran.
    await runWebhook(VOICE_MESSAGE)

    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledWith(
      expect.objectContaining({ inboundMessageId: 'wamid.VOICE1' }),
    )
  })

  it('still does not dispatch for a non-text, non-audio message', async () => {
    // An image has no text and the AI cannot see it — no dispatch.
    const IMAGE_MESSAGE = {
      id: 'wamid.IMG2',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'image',
      image: { id: 'img-1', mime_type: 'image/jpeg' },
    }
    await runWebhook(IMAGE_MESSAGE)

    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })
})

// ============================================================
// Business-scoped user IDs (issue #519)
//
// Meta stopped sending the phone number for a customer who has adopted
// a WhatsApp username: `messages[].from` and `contacts[].wa_id` are
// both absent, and only `from_user_id` / `user_id` identify them.
//
// Before the fix, `normalizePhone(undefined)` gave '', which
// `findExistingContact` refuses to look up, so every such delivery
// inserted a NEW contact — and migration 022's unique index is partial
// (`WHERE phone_normalized <> ''`) so nothing stopped it. One contact
// and one conversation per inbound message.
// ============================================================

const USERNAME_ONLY_MESSAGE = {
  id: 'wamid.BSUID1',
  from_user_id: 'US.13491208655302741918',
  from_parent_user_id: 'US.ENT.11815799212886844830',
  timestamp: '1700000000',
  type: 'text',
  text: { body: 'does it come in another color?' },
}

const USERNAME_ONLY_CONTACTS = [
  {
    profile: { name: 'Sheena Nelson', username: 'realsheenanelson' },
    user_id: 'US.13491208655302741918',
    parent_user_id: 'US.ENT.11815799212886844830',
  },
]

describe('inbound webhook: business-scoped user IDs (#519)', () => {
  it('creates ONE contact keyed on the BSUID when Meta sends no phone', async () => {
    // Nothing on file under either key yet.
    h.state.contactByWaUserId = null
    mockFindExistingContact.mockResolvedValue(null)

    await runWebhook(USERNAME_ONLY_MESSAGE, USERNAME_ONLY_CONTACTS)

    expect(h.state.contactInserts).toHaveLength(1)
    expect(h.state.contactInserts[0]).toMatchObject({
      account_id: 'acc-1',
      phone: '',
      wa_user_id: 'US.13491208655302741918',
      wa_parent_user_id: 'US.ENT.11815799212886844830',
      wa_username: 'realsheenanelson',
      name: 'Sheena Nelson',
    })
    // The message still lands in the thread.
    expect(h.state.upsertCalls).toHaveLength(1)
  })

  it('never looks the sender up by phone when there is no phone', async () => {
    h.state.contactByWaUserId = null
    mockFindExistingContact.mockResolvedValue(null)

    await runWebhook(USERNAME_ONLY_MESSAGE, USERNAME_ONLY_CONTACTS)

    // The old code called this with '' and got null every time, which
    // is exactly how the duplicate contacts got created.
    expect(mockFindExistingContact).not.toHaveBeenCalled()
  })

  it('reuses the existing contact on the SECOND message from the same BSUID', async () => {
    // The row the first message created.
    h.state.contactByWaUserId = {
      id: 'contact-bsuid',
      name: 'Sheena Nelson',
      phone: '',
      wa_user_id: 'US.13491208655302741918',
      wa_parent_user_id: 'US.ENT.11815799212886844830',
      wa_username: 'realsheenanelson',
    }
    mockFindExistingContact.mockResolvedValue(null)

    await runWebhook(
      { ...USERNAME_ONLY_MESSAGE, id: 'wamid.BSUID2' },
      USERNAME_ONLY_CONTACTS,
    )

    expect(h.state.contactInserts).toHaveLength(0)
    // Nothing about the identity changed, so no pointless UPDATE either.
    expect(h.state.contactUpdates).toHaveLength(0)
  })

  it('backfills the BSUID onto a contact we already knew by phone', async () => {
    // Transition payload: Meta sends both keys. We match on the phone
    // and stamp the BSUID so the next phone-less message still finds
    // this row instead of forking a new one.
    mockFindExistingContact.mockResolvedValue({
      id: 'contact-1',
      name: 'Pablo',
      phone: '16505551234',
    })

    await runWebhook(
      {
        id: 'wamid.BOTH',
        from: '16505551234',
        from_user_id: 'US.13491208655302741918',
        timestamp: '1700000000',
        type: 'text',
        text: { body: 'hi' },
      },
      [
        {
          profile: { name: 'Pablo', username: 'pablomorales' },
          wa_id: '16505551234',
          user_id: 'US.13491208655302741918',
        },
      ],
    )

    expect(h.state.contactInserts).toHaveLength(0)
    expect(h.state.contactUpdates).toHaveLength(1)
    expect(h.state.contactUpdates[0]).toMatchObject({
      wa_user_id: 'US.13491208655302741918',
      wa_username: 'pablomorales',
    })
    // The number we already had is left alone.
    expect(h.state.contactUpdates[0]).not.toHaveProperty('phone')
  })

  it('fills in the phone once Meta finally discloses it', async () => {
    h.state.contactByWaUserId = {
      id: 'contact-bsuid',
      name: 'Sheena Nelson',
      phone: '',
      wa_user_id: 'US.13491208655302741918',
      wa_username: 'realsheenanelson',
    }

    await runWebhook(
      {
        ...USERNAME_ONLY_MESSAGE,
        id: 'wamid.BSUID3',
        from: '16505551234',
      },
      USERNAME_ONLY_CONTACTS,
    )

    expect(h.state.contactUpdates).toHaveLength(1)
    expect(h.state.contactUpdates[0]).toMatchObject({ phone: '16505551234' })
  })

  it('drops a delivery that carries neither key rather than inventing a contact', async () => {
    mockFindExistingContact.mockResolvedValue(null)

    const res = await runWebhook(
      {
        id: 'wamid.ANON',
        timestamp: '1700000000',
        type: 'text',
        text: { body: 'who am i' },
      },
      [{ profile: { name: 'Nobody' } }],
    )

    expect(h.state.contactInserts).toHaveLength(0)
    expect(h.state.upsertCalls).toHaveLength(0)
    // Still a 200 — Meta must not be told to retry a payload we can
    // never process.
    expect(
      (res as unknown as { init?: { status?: number } }).init?.status,
    ).toBe(200)
  })

  it('leaves the legacy phone-only payload behaving exactly as before', async () => {
    await runWebhook()

    expect(mockFindExistingContact).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      '15551230000',
    )
    expect(h.state.contactInserts).toHaveLength(0)
    expect(h.state.contactUpdates).toHaveLength(0)
    expect(h.state.upsertCalls).toHaveLength(1)
  })
})

describe('inbound webhook: contact name backfill (#519 regression guard)', () => {
  it('never overwrites an edited name with the phone number', async () => {
    // Meta sends no profile name. The display fallback would resolve to
    // the phone number, and writing that back would replace whatever an
    // agent typed on the contact — on every single inbound message.
    mockFindExistingContact.mockResolvedValue({
      id: 'contact-1',
      name: 'Ada (VIP, calls Mondays)',
      phone: '15551230000',
    })

    await runWebhook(TEXT_MESSAGE, [{ wa_id: '15551230000', profile: {} }])

    expect(h.state.contactUpdates).toHaveLength(0)
  })

  it('does adopt a username when that is all Meta gives us', async () => {
    mockFindExistingContact.mockResolvedValue({
      id: 'contact-1',
      name: '15551230000',
      phone: '15551230000',
    })

    await runWebhook(TEXT_MESSAGE, [
      { wa_id: '15551230000', profile: { username: 'ada' } },
    ])

    expect(h.state.contactUpdates[0]).toMatchObject({ name: 'ada' })
  })
})

describe('template-lifecycle webhooks: WABA id is threaded to the handler (#534)', () => {
  it('passes entry.id as wabaId so an unknown template can be stubbed for the right account', async () => {
    const value = {
      event: 'APPROVED',
      message_template_id: '4242',
      message_template_name: 'created_in_meta',
      message_template_language: 'en_US',
    }
    const body = {
      entry: [
        {
          id: 'WABA-1',
          changes: [{ field: 'message_template_status_update', value }],
        },
      ],
    }
    const req = signedPost(JSON.stringify(body))

    await POST(req)
    for (const cb of h.state.afterCallbacks) await cb()

    const mockHandle = vi.mocked(handleTemplateWebhookChange)
    expect(mockHandle).toHaveBeenCalledTimes(1)
    expect(mockHandle.mock.calls[0][0]).toEqual({
      field: 'message_template_status_update',
      value,
      wabaId: 'WABA-1',
    })
    // A template event must not fall through to the messaging branch.
    expect(h.state.upsertCalls).toHaveLength(0)
  })
})

describe('status webhook: failed statuses keep Meta\'s reason (#535)', () => {
  const FAILED_STATUS = {
    id: 'wamid.OUT1',
    status: 'failed',
    timestamp: '1700000100',
    recipient_id: '15551230000',
    errors: [
      {
        code: 131049,
        title: 'This message was not delivered to maintain healthy ecosystem engagement.',
        message: 'This message was not delivered to maintain healthy ecosystem engagement.',
        error_data: {
          details:
            'In order to maintain a healthy ecosystem engagement, the message failed to be delivered.',
        },
        href: 'https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes/',
      },
    ],
  }

  it('hands code, title and details to the message status sync with the status', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await runStatusWebhook(FAILED_STATUS)
    } finally {
      warn.mockRestore()
    }

    expect(h.applyMessageStatus).toHaveBeenCalledTimes(1)
    expect(h.applyMessageStatus.mock.calls[0][2]).toEqual({
      wamid: 'wamid.OUT1',
      status: 'failed',
      failure: {
        code: 131049,
        title: FAILED_STATUS.errors[0].title,
        details: FAILED_STATUS.errors[0].error_data.details,
      },
      statusAt: new Date(1700000100 * 1000).toISOString(),
    })
  })

  it('logs one warning line carrying the wamid, code and title', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await runStatusWebhook(FAILED_STATUS)
      expect(warn).toHaveBeenCalledTimes(1)
      const line = String(warn.mock.calls[0][0])
      expect(line).toContain('wamid.OUT1')
      expect(line).toContain('131049')
      expect(line).toContain(FAILED_STATUS.errors[0].title)
      expect(line).toContain(FAILED_STATUS.errors[0].error_data.details)
    } finally {
      warn.mockRestore()
    }
  })

  it('folds the reason into broadcast_recipients.error_message', async () => {
    h.state.broadcastRecipient = { id: 'rec-1', status: 'sent' }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await runStatusWebhook(FAILED_STATUS)
    } finally {
      warn.mockRestore()
    }

    expect(h.state.recipientUpdates).toHaveLength(1)
    expect(h.state.recipientUpdates[0].status).toBe('failed')
    const reason = String(h.state.recipientUpdates[0].error_message)
    expect(reason).toContain('131049')
    expect(reason).toContain(FAILED_STATUS.errors[0].title)
    expect(reason).toContain(FAILED_STATUS.errors[0].error_data.details)
  })

  it('a failed status with no errors array still flips status and stores no reason', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await runStatusWebhook({ ...FAILED_STATUS, errors: undefined })
    } finally {
      warn.mockRestore()
    }
    expect(warn).not.toHaveBeenCalled()
    expect(h.applyMessageStatus.mock.calls[0][2]).toMatchObject({
      status: 'failed',
      failure: null,
    })
  })

  it('a plain delivered status updates only status — error columns untouched', async () => {
    h.state.broadcastRecipient = { id: 'rec-1', status: 'sent' }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await runStatusWebhook({
        id: 'wamid.OUT1',
        status: 'delivered',
        timestamp: '1700000100',
        recipient_id: '15551230000',
      })
    } finally {
      warn.mockRestore()
    }

    expect(warn).not.toHaveBeenCalled()
    expect(h.applyMessageStatus.mock.calls[0][2]).toMatchObject({
      status: 'delivered',
      failure: null,
    })
    expect(h.state.recipientUpdates).toHaveLength(1)
    expect(h.state.recipientUpdates[0]).not.toHaveProperty('error_message')
    expect(h.state.recipientUpdates[0]).not.toHaveProperty('error_code')
  })

  it('a late delivered status never regresses a recipient that is already read', async () => {
    h.state.broadcastRecipient = { id: 'rec-1', status: 'read' }
    await runStatusWebhook({
      id: 'wamid.OUT1',
      status: 'delivered',
      timestamp: '1700000100',
      recipient_id: '15551230000',
    })

    expect(h.applyMessageStatus.mock.calls[0][2]).toMatchObject({
      status: 'delivered',
    })
    expect(h.state.recipientUpdates).toHaveLength(0)
  })
})

describe('inbound webhook: automation waiting for a reply', () => {
  const triggersFired = () =>
    h.runAutomationsForTrigger.mock.calls.map(
      (call) => (call[0] as { triggerType: string }).triggerType,
    )

  it('offers the message to a waiting automation before any trigger fires', async () => {
    await runWebhook()

    expect(h.resumeAwaitingReply).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({ message_text: 'hello' }),
      }),
    )
    // Nothing was waiting, so the content triggers fire as normal.
    expect(triggersFired()).toEqual(
      expect.arrayContaining(['new_message_received', 'keyword_match']),
    )
  })

  it('suppresses content triggers and AI reply when a waiting automation took it', async () => {
    h.resumeAwaitingReply.mockResolvedValue(true)

    await runWebhook()

    expect(triggersFired()).not.toContain('new_message_received')
    expect(triggersFired()).not.toContain('keyword_match')
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('leaves the message to a flow that consumed it', async () => {
    h.dispatchInboundToFlows.mockResolvedValue({ consumed: true })

    await runWebhook()

    expect(h.resumeAwaitingReply).not.toHaveBeenCalled()
  })
})

describe('inbound webhook: oversized body cap', () => {
  it('answers 413 for a body over the cap and schedules no processing', async () => {
    const before = h.state.afterCallbacks.length
    const res = (await POST(signedPost('x'.repeat(MAX_WEBHOOK_BODY_BYTES + 1)))) as unknown as {
      init?: { status?: number }
    }
    expect(res.init?.status).toBe(413)
    expect(h.state.afterCallbacks).toHaveLength(before)
  })

  it('answers 413 from the declared Content-Length alone', async () => {
    const before = h.state.afterCallbacks.length
    const req = new Request('http://localhost/api/whatsapp/webhook', {
      method: 'POST',
      headers: { 'content-length': String(MAX_WEBHOOK_BODY_BYTES + 1), 'x-hub-signature-256': 'sha256=stub' },
      body: '{}',
    })
    const res = (await POST(req)) as unknown as { init?: { status?: number } }
    expect(res.init?.status).toBe(413)
    expect(h.state.afterCallbacks).toHaveLength(before)
  })

  it('lets a body at the cap through to JSON parsing', async () => {
    const res = (await POST(signedPost('x'.repeat(MAX_WEBHOOK_BODY_BYTES)))) as unknown as {
      init?: { status?: number }
    }
    expect(res.init?.status).toBe(400)
  })
})

describe('status webhook: scoped to the receiving number', () => {
  const DELIVERED = {
    id: 'wamid.OUT1',
    status: 'delivered',
    timestamp: '1700000100',
    recipient_id: '15551230000',
  }

  it('resolves the account from metadata.phone_number_id before touching messages', async () => {
    await runStatusWebhook(DELIVERED)

    expect(h.state.whatsappConfigLookups).toEqual([
      { columns: 'account_id', value: 'pn-1' },
    ])
    expect(h.applyMessageStatus).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      expect.objectContaining({ wamid: 'wamid.OUT1' }),
    )
  })

  it('dispatches message.status_updated to that account for each row that advanced', async () => {
    h.applyMessageStatus.mockResolvedValue([{ id: 'm1', conversation_id: 'conv-9' }])

    await runStatusWebhook(DELIVERED)

    expect(h.dispatchWebhookEvent).toHaveBeenCalledTimes(1)
    expect(h.dispatchWebhookEvent.mock.calls[0].slice(1)).toEqual([
      'acc-1',
      'message.status_updated',
      {
        whatsapp_message_id: 'wamid.OUT1',
        conversation_id: 'conv-9',
        status: 'delivered',
      },
    ])
  })

  it('dispatches nothing when the status was stale and moved no row', async () => {
    await runStatusWebhook(DELIVERED)
    expect(h.dispatchWebhookEvent).not.toHaveBeenCalled()
  })
})

describe('inbound webhook: first_inbound_message fires once', () => {
  const firstInboundRuns = () =>
    h.runAutomationsForTrigger.mock.calls.filter(
      ([arg]) => arg.triggerType === 'first_inbound_message',
    ).length

  it('claims the conversation atomically so a concurrent second message does not refire it', async () => {
    await runWebhook()
    h.state.afterCallbacks = []
    await runWebhook({ ...TEXT_MESSAGE, id: 'wamid.TEST2' })

    expect(h.state.firstInboundClaims).toBe(2)
    expect(firstInboundRuns()).toBe(1)
  })

  it('does not claim on a replayed delivery', async () => {
    h.state.messageUpsertResult = []
    await runWebhook()
    expect(h.state.firstInboundClaims).toBe(0)
  })
})

describe('inbound webhook: support mode', () => {
  const triggersFired = () =>
    h.runAutomationsForTrigger.mock.calls.map(
      (call) => (call[0] as { triggerType: string }).triggerType,
    )

  it('skips content triggers for a support-tagged contact', async () => {
    h.isSupportConversation.mockResolvedValue(true)
    await runWebhook()

    // No keyword / new-message automation may double-reply next to
    // Gemini, and the thread must not be re-assigned mid-chat.
    expect(triggersFired()).not.toContain('new_message_received')
    expect(triggersFired()).not.toContain('keyword_match')
    // Relationship triggers still fire, and the AI dispatcher is still
    // invoked — the support-mode gate lives inside it.
    expect(triggersFired()).toContain('first_inbound_message')
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
  })

  it('still fires interactive_reply for a button tap in support mode', async () => {
    h.isSupportConversation.mockResolvedValue(true)
    await runWebhook({
      id: 'wamid.BTN1',
      from: '15551230000',
      timestamp: '1700000000',
      type: 'button',
      button: { text: 'Services', payload: 'btn_1' },
      context: { id: 'wamid.BROADCAST1' },
    })

    expect(triggersFired()).toContain('interactive_reply')
    expect(triggersFired()).not.toContain('new_message_received')
    expect(triggersFired()).not.toContain('keyword_match')
    // A button tap is not a free-text question — no AI reply.
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('fires content triggers as normal when not in support mode', async () => {
    await runWebhook()

    expect(triggersFired()).toEqual(
      expect.arrayContaining(['new_message_received', 'keyword_match']),
    )
  })
})

describe('inbound webhook: per-chat AI toggle (override)', () => {
  const triggersFired = () =>
    h.runAutomationsForTrigger.mock.calls.map(
      (call) => (call[0] as { triggerType: string }).triggerType,
    )

  it('skips content triggers for a pinned-on chat', async () => {
    h.isAiOverrideEnabled.mockResolvedValue(true)
    await runWebhook()

    // No keyword / new-message automation may double-reply next to
    // Gemini — the dispatcher lifts the stand-down for this chat, so
    // the triggers are suppressed here just like in support mode.
    expect(triggersFired()).not.toContain('new_message_received')
    expect(triggersFired()).not.toContain('keyword_match')
    // Relationship triggers still fire, and the AI dispatcher is still
    // invoked — the override gate lives inside it.
    expect(triggersFired()).toContain('first_inbound_message')
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
  })

  it('fires content triggers as normal when the chat is not pinned on', async () => {
    await runWebhook()

    expect(triggersFired()).toEqual(
      expect.arrayContaining(['new_message_received', 'keyword_match']),
    )
  })
})

describe('inbound webhook: welcome "Baat Krein" voice greeting (2026-12-09)', () => {
  // The tap otherwise gets NO reply: the Welcome Flow advances it to
  // its `end` node (which sends nothing) and the AI gate skips
  // interactive taps. The webhook answers it with ONE forced voice
  // greeting via `dispatchInboundToAiReply` — gender from the
  // contact's display name, never guessed.
  const MALE_GREETING =
    'Assalam-o-Alaikum, kya haal hai? Haan sir, kis cheez ke baare mein help chahiye?'
  const FEMALE_GREETING =
    'Assalam-o-Alaikum, kya haal hai? Haan ji, kis cheez ke baare mein help chahiye?'

  const BAAT_KREIN_TAP = {
    id: 'wamid.TAP1',
    from: '15551230000',
    timestamp: '1700000000',
    type: 'interactive',
    interactive: {
      type: 'button_reply',
      button_reply: { id: 'btn3', title: 'Baat Krein ❤️' },
    },
  }

  const WELCOME_FLOW_COMPLETED = {
    consumed: true,
    flow_run_id: 'run-1',
    outcome: 'completed',
  }

  async function runBaatKreinTap(name: string, flowResult: unknown) {
    mockFindExistingContact.mockResolvedValue({
      id: 'contact-1',
      name,
      phone: '15551230000',
    })
    h.dispatchInboundToFlows.mockResolvedValue(flowResult)
    h.state.flowRunRow = { flow_id: WELCOME_FLOW_ID }
    await runWebhook(BAAT_KREIN_TAP, [
      { wa_id: '15551230000', profile: { name } },
    ])
  }

  it('male name → forced Fenrir voice greeting, exactly once', async () => {
    await runBaatKreinTap('Muhammad Arslan Khan', WELCOME_FLOW_COMPLETED)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acc-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        configOwnerUserId: 'user-1',
        inboundMessageId: 'wamid.TAP1',
        forcedVoiceGreeting: {
          text: MALE_GREETING,
          voiceName: 'Fenrir',
        },
      }),
    )
  })

  it('female name → forced Aoede voice greeting, never "sir"', async () => {
    await runBaatKreinTap('Fatima Zahra', WELCOME_FLOW_COMPLETED)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledWith(
      expect.objectContaining({
        forcedVoiceGreeting: {
          text: FEMALE_GREETING,
          voiceName: 'Aoede',
        },
      }),
    )
    const args = h.dispatchInboundToAiReply.mock.calls[0][0] as {
      forcedVoiceGreeting: { text: string }
    }
    expect(args.forcedVoiceGreeting.text).not.toContain('sir')
  })

  it('unknown name → neutral "ji" greeting in the account default voice (no voiceName passed)', async () => {
    await runBaatKreinTap('Ada', WELCOME_FLOW_COMPLETED)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledWith(
      expect.objectContaining({
        forcedVoiceGreeting: { text: NEUTRAL_WELCOME_GREETING },
      }),
    )
  })

  it('a non-btn3 tap never greets', async () => {
    mockFindExistingContact.mockResolvedValue({
      id: 'contact-1',
      name: 'Muhammad Arslan Khan',
      phone: '15551230000',
    })
    h.dispatchInboundToFlows.mockResolvedValue(WELCOME_FLOW_COMPLETED)
    h.state.flowRunRow = { flow_id: WELCOME_FLOW_ID }
    await runWebhook(
      {
        id: 'wamid.TAP2',
        from: '15551230000',
        timestamp: '1700000000',
        type: 'interactive',
        interactive: {
          type: 'button_reply',
          button_reply: { id: 'svcmore', title: 'More services' },
        },
      },
      [{ wa_id: '15551230000', profile: { name: 'Muhammad Arslan Khan' } }],
    )
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('a btn3 tap the flow did not consume never greets', async () => {
    await runBaatKreinTap('Muhammad Arslan Khan', {
      consumed: false,
      outcome: 'no_match',
    })
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('a btn3 tap that completed a DIFFERENT flow never greets', async () => {
    mockFindExistingContact.mockResolvedValue({
      id: 'contact-1',
      name: 'Muhammad Arslan Khan',
      phone: '15551230000',
    })
    h.dispatchInboundToFlows.mockResolvedValue(WELCOME_FLOW_COMPLETED)
    // The Order Confirm flow, not the Welcome Flow.
    h.state.flowRunRow = { flow_id: '01221a7e-87a2-462c-835b-c8845f20afa4' }
    await runWebhook(BAAT_KREIN_TAP, [
      { wa_id: '15551230000', profile: { name: 'Muhammad Arslan Khan' } },
    ])
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('a duplicate tap (duplicate_inbound_ignored) never greets again', async () => {
    await runBaatKreinTap('Muhammad Arslan Khan', {
      consumed: true,
      flow_run_id: 'run-1',
      outcome: 'duplicate_inbound_ignored',
    })
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('a plain text message dispatches the AI reply WITHOUT a forced greeting', async () => {
    await runWebhook()
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
    const args = h.dispatchInboundToAiReply.mock.calls[0][0] as Record<
      string,
      unknown
    >
    expect(args).not.toHaveProperty('forcedVoiceGreeting')
  })
})

describe('inbound webhook: AI interactive-button taps route back to the AI (goal_79d2a946dcc9)', () => {
  // Worker A sends AI buttons with `ai_`-prefixed ids
  // (src/lib/ai/interactive-reply.ts). The return path lives here: the
  // tap's button title was persisted as content_text, and
  // dispatchInboundToAiReply answers the latest inbound message's
  // content_text — so the AI answers the tap exactly as if the
  // customer had typed the title. The mocked dispatcher takes no
  // text argument, so these tests assert the dispatch call (with the
  // tap's inboundMessageId) AND the persisted row the real
  // dispatcher reads the title from.
  function aiTap(replyId: string, title: string, messageId = 'wamid.AI1') {
    return {
      id: messageId,
      from: '15551230000',
      timestamp: '1700000000',
      type: 'interactive',
      interactive: {
        type: 'button_reply',
        button_reply: { id: replyId, title },
      },
    }
  }

  it('an ai_service_tiktok tap dispatches the AI reply with the button title as the inbound text', async () => {
    await runWebhook(aiTap('ai_service_tiktok', 'TikTok'))

    expect(h.state.upsertCalls[0].row).toMatchObject({
      content_type: 'interactive',
      content_text: 'TikTok',
      interactive_reply_id: 'ai_service_tiktok',
    })
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledWith(
      expect.objectContaining({ inboundMessageId: 'wamid.AI1' }),
    )
    const args = h.dispatchInboundToAiReply.mock.calls[0][0] as Record<
      string,
      unknown
    >
    expect(args).not.toHaveProperty('forcedVoiceGreeting')
  })

  it('an ai_order_confirm_yes tap dispatches the AI reply', async () => {
    await runWebhook(
      aiTap('ai_order_confirm_yes', 'Yes, confirm my order', 'wamid.AI2'),
    )

    expect(h.state.upsertCalls[0].row).toMatchObject({
      content_text: 'Yes, confirm my order',
      interactive_reply_id: 'ai_order_confirm_yes',
    })
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledWith(
      expect.objectContaining({ inboundMessageId: 'wamid.AI2' }),
    )
  })

  it('a non-ai_ interactive tap keeps today\u2019s behaviour: no AI dispatch via this gate', async () => {
    await runWebhook(aiTap('btn2', 'Prices', 'wamid.AI3'))

    expect(h.state.upsertCalls[0].row).toMatchObject({
      content_text: 'Prices',
      interactive_reply_id: 'btn2',
    })
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('a btn3 (Welcome Flow) tap dispatches ONLY the forced greeting — the gate adds no second dispatch', async () => {
    mockFindExistingContact.mockResolvedValue({
      id: 'contact-1',
      name: 'Muhammad Arslan Khan',
      phone: '15551230000',
    })
    h.dispatchInboundToFlows.mockResolvedValue({
      consumed: true,
      flow_run_id: 'run-1',
      outcome: 'completed',
    })
    h.state.flowRunRow = { flow_id: WELCOME_FLOW_ID }
    await runWebhook(aiTap('btn3', 'Baat Krein ❤️', 'wamid.TAP1'), [
      { wa_id: '15551230000', profile: { name: 'Muhammad Arslan Khan' } },
    ])

    // Exactly one dispatch: the Welcome forced greeting above the
    // gate. If the gate also fired for this tap there would be two.
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
    const args = h.dispatchInboundToAiReply.mock.calls[0][0] as Record<
      string,
      unknown
    >
    expect(args).toHaveProperty('forcedVoiceGreeting')
  })

  it('a plain text message is unchanged: AI dispatch, no forced greeting', async () => {
    await runWebhook()

    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
    const args = h.dispatchInboundToAiReply.mock.calls[0][0] as Record<
      string,
      unknown
    >
    expect(args).not.toHaveProperty('forcedVoiceGreeting')
  })

  it('an ai_ tap consumed by a flow does NOT double-fire to the AI', async () => {
    h.dispatchInboundToFlows.mockResolvedValue({
      consumed: true,
      flow_run_id: 'run-9',
      outcome: 'advanced',
    })
    await runWebhook(aiTap('ai_service_tiktok', 'TikTok'))

    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('an ai_ tap resumed by a parked automation does NOT double-fire to the AI', async () => {
    h.resumeAwaitingReply.mockResolvedValue(true)
    await runWebhook(aiTap('ai_payment_done_yes', 'Yes, payment done'))

    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('an ai_ tap consumed by a flow stays consumed even in an auto-pinned chat', async () => {
    // The first-inbound auto-pin exception answers a flow-consumed
    // TEXT message; it must not extend to ai_ taps.
    h.dispatchInboundToFlows.mockResolvedValue({
      consumed: true,
      flow_run_id: 'run-9',
      outcome: 'advanced',
    })
    h.maybeAutoPinAiForNewContact.mockResolvedValue(true)
    await runWebhook(aiTap('ai_service_tiktok', 'TikTok'))

    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })
})
