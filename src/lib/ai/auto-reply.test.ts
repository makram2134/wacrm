import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AiConfig } from './types'

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  isSupportConversation: vi.fn(),
  latestInboundMessage: vi.fn(),
  transcribeVoiceNote: vi.fn(),
  getStorePrices: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    claim: true as boolean,
    rpcError: null as { message: string } | null,
    updatePayload: null as Record<string, unknown> | null,
    updates: [] as { payload: Record<string, unknown>; isNull: string[] }[],
    rpcCalls: [] as { name: string; args: unknown }[],
    latestInbound: [] as { message_id: string }[],
  },
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./query', () => ({
  latestInboundMessage: h.latestInboundMessage,
  latestUserMessage: (messages: { role: string; content: string }[]) => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return messages[i].content
    }
    return messages.length > 0 ? messages[messages.length - 1].content : ''
  },
}))
vi.mock('@/lib/store-prices', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/store-prices')>()
  return { ...actual, getStorePrices: h.getStorePrices }
})
vi.mock('./transcribe', () => ({ transcribeVoiceNote: h.transcribeVoiceNote }))
vi.mock('./support', () => ({
  isSupportConversation: h.isSupportConversation,
}))
vi.mock('./context', () => ({ buildConversationContext: h.buildConversationContext }))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTypingIndicator: h.sendTypingIndicator,
}))
// The dispatcher throttles on the real in-memory limiter (30/min per
// account); with ~45 dispatches in this file the later tests would
// silently hit it. The limiter itself is covered by its own tests —
// here it always allows, so every dispatch reaches the LLM mock.
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true, remaining: 29, reset: 0, limit: 30 }),
  RATE_LIMITS: { aiAutoReplyAccount: { limit: 30, windowMs: 60_000 } },
}))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        // .select().eq().eq().in().limit() → active auto-responders
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.autoResponders, error: null }),
        }
        return chain
      }
      if (table === 'messages') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.latestInbound, error: null }),
        }
        return chain
      }
      // conversations
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: h.state.conv, error: null }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          h.state.updatePayload = { ...h.state.updatePayload, ...payload }
          const record = { payload, isNull: [] as string[] }
          h.state.updates.push(record)
          const result = Promise.resolve({ error: null })
          const filter = Object.assign(result, {
            is: (column: string) => {
              record.isNull.push(column)
              return result
            },
          })
          return { eq: () => filter }
        },
      }
    },
    rpc: (name: string, args: unknown) => {
      h.state.rpcCalls.push({ name, args })
      return Promise.resolve({ data: h.state.claim, error: h.state.rpcError })
    },
  }),
}))

import {
  dispatchInboundToAiReply,
  PINNED_ON_HANDOFF_FALLBACK,
  VOICE_TRANSCRIPTION_FALLBACK,
} from './auto-reply'

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  inboundMessageId: 'wamid.inbound-1',
}

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    baseUrl: null,
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

beforeEach(() => {
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  }
  h.state.autoResponders = []
  h.state.claim = true
  h.state.rpcError = null
  h.state.updatePayload = null
  h.state.updates = []
  h.state.rpcCalls = []
  h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }]
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
  h.retrieveKnowledge.mockResolvedValue([])
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false })
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
  h.loadAccountMetaCredentials.mockResolvedValue({
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
  })
  h.sendTypingIndicator.mockResolvedValue(undefined)
  h.isSupportConversation.mockResolvedValue(false)
  h.latestInboundMessage.mockResolvedValue(null)
  h.transcribeVoiceNote.mockResolvedValue('transcribed voice text')
  h.getStorePrices.mockResolvedValue([
    { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [150] },
    { category: 'TikTok', name: 'TikTok 1000 Followers', prices: [459, 589, 659] },
  ])
})

function geminiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return aiConfig({
    provider: 'openai_compatible',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    ...overrides,
  })
}

describe('dispatchInboundToAiReply — eligibility gates', () => {
  it('bumps the reply counter and sends on the happy path', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'bump_ai_reply_count',
        args: { conversation_id: 'conv-1', allow_assigned: false },
      },
    ])
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.'])
    await dispatchInboundToAiReply(ARGS)
    expect(h.retrieveKnowledge).toHaveBeenCalled()
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Returns accepted within 30 days.')
  })

  it('stands down when an active message-level automation exists', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('does not send when the counter bump is refused after a human takeover', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    // It still attempts the bump, but the send is skipped.
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when the counter bump is refused after a human takeover', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('still sends when the counter bump errors (migration not applied yet)', async () => {
    // The count is observability only now — a missing
    // `bump_ai_reply_count` must not cost the customer their reply.
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.state.rpcError = { message: 'function bump_ai_reply_count does not exist' }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(err).toHaveBeenCalledWith(
      expect.stringContaining('bump_ai_reply_count failed'),
      expect.anything(),
    )
    err.mockRestore()
  })

  it('leaves the reply to the newer run when another inbound arrived', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-2' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('replies when the triggering inbound is still the latest', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('skips when AI is off / not configured', async () => {
    h.loadAiConfig.mockResolvedValue(null)
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when a human agent is assigned', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('skips when auto-reply was disabled on this conversation', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('replies past the old per-conversation cap — the cap is removed', async () => {
    // ai_reply_count 500 against a stored max of 3: before the removal
    // this stood down; now the bot answers every inbound.
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 500,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'bump_ai_reply_count',
        args: { conversation_id: 'conv-1', allow_assigned: false },
      },
    ])
  })

  it('skips when there is nothing to reply to', async () => {
    h.buildConversationContext.mockResolvedValue([])
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — voice notes', () => {
  const voiceRow = {
    content_type: 'audio',
    content_text: null,
    media_url: 'https://example.supabase.co/voice.ogg',
    media_type: 'audio/ogg; codecs=opus',
  }

  it('transcribes a voice note and answers it in the customer’s language (Hinglish)', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.latestInboundMessage.mockResolvedValue(voiceRow)
    h.transcribeVoiceNote.mockResolvedValue('TikTok followers chahiye')
    await dispatchInboundToAiReply(ARGS)

    expect(h.transcribeVoiceNote).toHaveBeenCalledWith(
      expect.objectContaining({
        audioUrl: 'https://example.supabase.co/voice.ogg',
        model: 'gemini-3.5-flash-lite',
      }),
    )
    const generateArgs = h.generateReply.mock.calls[0][0]
    expect(generateArgs.messages.at(-1)).toEqual({
      role: 'user',
      content: '[Voice message] TikTok followers chahiye',
    })
    // Feature 3 (batch 8) SUPERSEDES the old "voice-note replies stay
    // English" rule: a Hinglish transcript gets a Hinglish reply.
    expect(generateArgs.systemPrompt).toContain('Roman Urdu / Hinglish')
    expect(generateArgs.systemPrompt).not.toContain('Reply in English')
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('still replies when a voice note is the only message (no text context)', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.buildConversationContext.mockResolvedValue([])
    h.latestInboundMessage.mockResolvedValue(voiceRow)
    h.transcribeVoiceNote.mockResolvedValue('price kya hai')
    await dispatchInboundToAiReply(ARGS)

    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('asks the customer to type when transcription fails', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.latestInboundMessage.mockResolvedValue(voiceRow)
    h.transcribeVoiceNote.mockRejectedValue(new Error('gemini down'))
    await dispatchInboundToAiReply(ARGS)

    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: VOICE_TRANSCRIPTION_FALLBACK,
      }),
    )
  })

  it('does not transcribe on a non-Gemini provider', async () => {
    // Default test config is provider 'openai' — voice notes keep
    // today's behaviour (no transcription, text context only).
    h.latestInboundMessage.mockResolvedValue(voiceRow)
    await dispatchInboundToAiReply(ARGS)

    expect(h.transcribeVoiceNote).not.toHaveBeenCalled()
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    const generateArgs = h.generateReply.mock.calls[0][0]
    expect(generateArgs.messages).toEqual([{ role: 'user', content: 'hi' }])
  })

  it('does not transcribe a typed message', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.latestInboundMessage.mockResolvedValue({
      content_type: 'text',
      content_text: 'hi',
      media_url: null,
      media_type: null,
    })
    await dispatchInboundToAiReply(ARGS)

    expect(h.transcribeVoiceNote).not.toHaveBeenCalled()
    expect(h.generateReply).toHaveBeenCalledTimes(1)
  })
})

describe('dispatchInboundToAiReply — support mode', () => {
  it('replies in support mode despite active automations and an assigned agent', async () => {
    h.isSupportConversation.mockResolvedValue(true)
    h.state.autoResponders = [{ id: 'auto-1' }]
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('still stands down in support mode when a human took over', async () => {
    h.isSupportConversation.mockResolvedValue(true)
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('replies in support mode past the old per-conversation cap', async () => {
    h.isSupportConversation.mockResolvedValue(true)
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 500,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })
})

describe('dispatchInboundToAiReply — per-chat AI toggle (override)', () => {
  it('replies despite active automations when the chat is pinned on', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
      ai_autoreply_override: true,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('replies despite an assigned agent when the chat is pinned on', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
      ai_autoreply_override: true,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    // The bump allows an assignee for pinned-on chats.
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'bump_ai_reply_count',
        args: { conversation_id: 'conv-1', allow_assigned: true },
      },
    ])
  })

  it('still stands down in a pinned-on chat when a human took over', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
      ai_autoreply_override: true,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('treats a missing override column as not pinned on (migration not applied)', async () => {
    // The row carries no `ai_autoreply_override` at all — the lookup
    // returns undefined, i.e. false, and the old stand-down applies.
    h.state.autoResponders = [{ id: 'auto-1' }]
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — typing indicator (#527)', () => {
  it('shows "typing…" on the inbound wamid before calling the LLM', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.loadAccountMetaCredentials).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
    )
    expect(h.sendTypingIndicator).toHaveBeenCalledTimes(1)
    expect(h.sendTypingIndicator).toHaveBeenCalledWith({
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      messageId: 'wamid.inbound-1',
    })
    // Ordering: the indicator goes out while the customer waits on the
    // model, not after the reply is already generated.
    const typingOrder = h.sendTypingIndicator.mock.invocationCallOrder[0]
    const llmOrder = h.generateReply.mock.invocationCallOrder[0]
    expect(typingOrder).toBeLessThan(llmOrder)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('still sends the reply when the indicator request fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.sendTypingIndicator.mockRejectedValue(new Error('Meta API error: 400'))
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('typing indicator failed'),
      expect.any(Error),
    )
    warn.mockRestore()
  })

  it('still sends the reply when the WhatsApp credentials cannot be loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.loadAccountMetaCredentials.mockRejectedValue(
      new Error('WhatsApp not configured for this account'),
    )
    await dispatchInboundToAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('skips the indicator when no inbound wamid is supplied', async () => {
    const { inboundMessageId: _omit, ...legacyArgs } = ARGS
    void _omit
    await dispatchInboundToAiReply(legacyArgs)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('does not fire when a gate short-circuits before the LLM', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — handoff', () => {
  it('disables auto-reply, clears the toggle pin, writes a summary, and does not send on handoff', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      ai_autoreply_override: false,
    })
    expect(h.state.updatePayload?.ai_handoff_summary).toContain(
      'AI agent handed off',
    )
    // No handoff target configured → conversation left unassigned.
    expect(h.state.updatePayload).not.toHaveProperty('assigned_agent_id')
  })

  it('routes to the configured handoff agent on handoff', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'agent-7',
    })
  })

  it('assigns the handoff agent only while the thread is still unassigned', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    const pause = h.state.updates.find((u) => 'ai_autoreply_disabled' in u.payload)
    const assign = h.state.updates.find((u) => 'assigned_agent_id' in u.payload)
    expect(pause?.payload).not.toHaveProperty('assigned_agent_id')
    expect(pause?.isNull).toEqual([])
    expect(assign?.payload).toEqual({ assigned_agent_id: 'agent-7' })
    expect(assign?.isNull).toEqual(['assigned_agent_id'])
  })
})

describe('dispatchInboundToAiReply — pinned-on handoff (2026-12-07 bug)', () => {
  function pinnedConv() {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 1,
      ai_autoreply_override: true,
    }
  }

  it('sends the stripped reply text on handoff and keeps the pin — no pause, no agent, no summary', async () => {
    pinnedConv()
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.generateReply.mockResolvedValue({
      text: 'Batayein aapko kaunsa package chahiye?',
      handoff: true,
    })
    await dispatchInboundToAiReply(ARGS)
    // The reply still goes out, through the normal send path.
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: 'Batayein aapko kaunsa package chahiye?',
      }),
    )
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'bump_ai_reply_count',
        args: { conversation_id: 'conv-1', allow_assigned: true },
      },
    ])
    // Nothing was written to the conversation: pin intact, bot not
    // disabled, no handoff agent, no summary.
    expect(h.state.updates).toHaveLength(0)
    expect(h.state.updatePayload).toBeNull()
  })

  it('sends the fallback on a marker-only handoff and keeps the pin', async () => {
    pinnedConv()
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: PINNED_ON_HANDOFF_FALLBACK,
      }),
    )
    expect(PINNED_ON_HANDOFF_FALLBACK).toContain(
      'https://ah-vision-store.vercel.app/',
    )
    expect(h.state.updates).toHaveLength(0)
    expect(h.state.updatePayload).toBeNull()
  })

  it('sends the fallback on an empty non-handoff reply in a pinned-on chat', async () => {
    pinnedConv()
    h.generateReply.mockResolvedValue({ text: '', handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: PINNED_ON_HANDOFF_FALLBACK,
      }),
    )
    expect(h.state.updates).toHaveLength(0)
  })

  it('still pauses and does not send on handoff when the chat is NOT pinned on — even with reply text', async () => {
    h.generateReply.mockResolvedValue({
      text: 'Batayein aapko kaunsa package chahiye?',
      handoff: true,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      ai_autoreply_override: false,
    })
  })

  it('still hands off in support mode — only the explicit pin overrides handoff', async () => {
    h.isSupportConversation.mockResolvedValue(true)
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      ai_autoreply_override: false,
    })
  })
})

describe('dispatchInboundToAiReply — verified store prices (Feature 1)', () => {
  it('injects the verified price list into the system prompt', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.getStorePrices).toHaveBeenCalledTimes(1)
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('1000 Likes — Rs 150')
    expect(systemPrompt).toContain('1000 Followers — Rs 459 / Rs 589 / Rs 659')
    expect(systemPrompt).toContain('Quote ONLY prices from this list')
    expect(systemPrompt).toContain('do NOT guess')
    expect(systemPrompt).toContain('https://ah-vision-store.vercel.app/pricing.html')
  })

  it('still replies when the price fetch falls back (never blocks the reply)', async () => {
    h.getStorePrices.mockRejectedValue(new Error('store down'))
    await dispatchInboundToAiReply(ARGS)
    // The dispatcher's own try/catch must not swallow the reply: a
    // price-list failure is a prompt downgrade, not a lost reply.
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })
})

describe('dispatchInboundToAiReply — language-aware replies (Feature 6)', () => {
  it('instructs a Roman Urdu reply for a Hinglish text message', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'TikTok likes ki price kya hai mujhe chahiye' },
    ])
    await dispatchInboundToAiReply(ARGS)
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Roman Urdu / Hinglish')
    expect(systemPrompt).not.toContain('Reply in English, even if they spoke')
  })

  it('instructs an Urdu-script reply for Urdu text', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'ٹک ٹاک لائکس کی قیمت کیا ہے؟' },
    ])
    await dispatchInboundToAiReply(ARGS)
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('The customer wrote in Urdu (Urdu script)')
  })

  it('adds no Hinglish/Urdu instruction for an English text message', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'What is the price of TikTok likes?' },
    ])
    await dispatchInboundToAiReply(ARGS)
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).not.toContain('Roman Urdu / Hinglish')
    expect(systemPrompt).not.toContain('The customer wrote in Urdu')
  })

  it('voice-note replies follow the transcript language (Hinglish → Hinglish)', async () => {
    // Feature 3 (batch 8) SUPERSEDES the old "voice-note replies stay
    // English" rule: the transcript's language drives the reply.
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.latestInboundMessage.mockResolvedValue({
      content_type: 'audio',
      content_text: null,
      media_url: 'https://example.supabase.co/voice.ogg',
      media_type: 'audio/ogg; codecs=opus',
    })
    h.transcribeVoiceNote.mockResolvedValue('TikTok followers chahiye')
    await dispatchInboundToAiReply(ARGS)
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Roman Urdu / Hinglish')
    expect(systemPrompt).not.toContain('Reply in English')
  })
})
