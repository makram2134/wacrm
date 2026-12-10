import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AiConfig } from './types'
// Real short-vs-explanatory classifier, used by the mock voice
// resolver below (the voice-mode module itself is mocked in this
// file, so the mirror re-implements `decideVoiceReply`'s matrix
// with the real classifier instead of a second hand-rolled copy).
import { isExplanatoryReply } from './reply-voice-decision'

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  engineSendMedia: vi.fn(),
  engineSendInteractiveButtons: vi.fn(),
  engineSendInteractiveList: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  isSupportConversation: vi.fn(),
  latestInboundMessage: vi.fn(),
  transcribeVoiceNote: vi.fn(),
  getStorePrices: vi.fn(),
  loadChatVoiceSettings: vi.fn(),
  resolveVoiceForReply: vi.fn(),
  saveLockedVoice: vi.fn(),
  synthesizeVoiceWithFallback: vi.fn(),
  loadElevenLabsConfig: vi.fn(),
  listElevenLabsVoices: vi.fn(),
  resolveRegistryVoiceId: vi.fn(),
  createElevenLabsClient: vi.fn(),
  synthesizeElevenLabsVoiceAsync: vi.fn(),
  waitForElevenLabsTts: vi.fn(),
  convertElevenLabsMp3ToVoiceNote: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    claim: true as boolean,
    rpcError: null as { message: string } | null,
    updatePayload: null as Record<string, unknown> | null,
    updates: [] as { payload: Record<string, unknown>; isNull: string[] }[],
    rpcCalls: [] as { name: string; args: unknown }[],
    latestInbound: [] as { message_id: string }[],
    // Voice-transcript persist (Part 2): .update() calls on the
    // messages table, with the .eq() they were scoped by.
    messageUpdates: [] as {
      payload: Record<string, unknown>
      eqCol: string
      eqVal: unknown
    }[],
    // 24h memory (Parts 1 + 5): the stored row for the conversation
    // under test, past delivered orders, and the row the
    // fire-and-forget refresh upserted after the reply.
    memory: null as Record<string, unknown> | null,
    // How many times the 24h memory row was loaded (maybeSingle on
    // `conversation_memories`) — the section-manage memory pin
    // asserts the load happens BEFORE the model call.
    memoryLoads: 0 as number,
    pastOrders: [] as Record<string, unknown>[],
    savedMemory: null as Record<string, unknown> | null,
    // Voice-reply mode for the conversation under test (default
    // 'automatic', mirroring the real loader's default).
    voiceMode: 'automatic' as string,
    // Locked resolved voice for the conversation under test
    // (default null = no lock yet).
    lockedVoice: null as string | null,
    // Writes the forced-greeting path made to the voice lock
    // (`conversation_voice_settings.resolved_voice`), in order.
    lockWrites: [] as {
      accountId: string
      conversationId: string
      voice: string | null
    }[],
    // voice_settings row for the account under test (default null =
    // no row, i.e. TTS not configured). ElevenLabs tests set an
    // enabled row.
    voiceSettings: null as Record<string, unknown> | null,
    // ElevenLabs registry rows for the account under test.
    registryVoices: [] as Record<string, unknown>[],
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
  engineSendMedia: h.engineSendMedia,
  engineSendInteractiveButtons: h.engineSendInteractiveButtons,
  engineSendInteractiveList: h.engineSendInteractiveList,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}))
// Voice-reply mode + TTS synthesis (2026-12-09 outage repro): the
// mode loader and the voice resolver are mocked with the real
// decision matrix (see `decideVoiceReply` in `./voice-mode`), and
// the synthesis helper is a mock so a test can make it THROW — the
// production failure the outage exposed. Default synthesis result
// is `{ ok: false }` (TTS unavailable), i.e. today's text fallback.
vi.mock('./voice-mode', () => ({
  loadChatVoiceSettings: h.loadChatVoiceSettings,
  resolveVoiceForReply: h.resolveVoiceForReply,
  saveLockedVoice: h.saveLockedVoice,
  // Mirror of the real `resolveElevenLabsGenderForMode` (see
  // `./voice-mode`): a known Gemini voice name decides, then an
  // explicit mode, then the default voice, then male.
  resolveElevenLabsGenderForMode: (args: {
    voiceName?: string | null
    mode?: string | null
    defaultVoice?: string | null
  }) => {
    const female = ['Aoede', 'Kore', 'Sulafat']
    const male = ['Fenrir', 'Charon']
    if (args.voiceName && female.includes(args.voiceName)) return 'female'
    if (args.voiceName && male.includes(args.voiceName)) return 'male'
    if (args.mode === 'female') return 'female'
    if (args.mode === 'male') return 'male'
    if (args.defaultVoice && female.includes(args.defaultVoice)) {
      return 'female'
    }
    return 'male'
  },
}))
vi.mock('@/lib/elevenlabs/config', () => ({
  loadElevenLabsConfig: h.loadElevenLabsConfig,
}))
vi.mock('@/lib/elevenlabs/voices', () => ({
  listElevenLabsVoices: h.listElevenLabsVoices,
  // Mirror of the real `resolveRegistryVoiceId`: the gender's
  // default first, else its first row, else null.
  resolveRegistryVoiceId: (
    voices: { gender: string; voice_id: string; is_default: boolean }[],
    gender: string,
  ) => {
    const forGender = voices.filter((v) => v.gender === gender)
    if (forGender.length === 0) return null
    return (forGender.find((v) => v.is_default) ?? forGender[0]).voice_id
  },
}))
vi.mock('@/lib/elevenlabs/client', () => ({
  createElevenLabsClient: h.createElevenLabsClient,
}))
vi.mock('@/lib/elevenlabs/tts', () => ({
  synthesizeElevenLabsVoiceAsync: h.synthesizeElevenLabsVoiceAsync,
  waitForElevenLabsTts: h.waitForElevenLabsTts,
  convertElevenLabsMp3ToVoiceNote: h.convertElevenLabsMp3ToVoiceNote,
}))
vi.mock('@/lib/experience/tts', () => ({
  GEMINI_TTS_MODEL: 'gemini-2.5-flash-preview-tts',
  GEMINI_TTS_MODEL_FAST: 'gemini-3.1-flash-tts-preview',
  // Mirror of the real `resolveTtsVoice`: a plausible override wins,
  // then the saved voice, then the default ('Fenrir').
  resolveTtsVoice: (
    settings: { voice?: string | null } | null,
    voiceOverride?: string | null,
  ) => {
    const override =
      typeof voiceOverride === 'string' ? voiceOverride.trim() : ''
    if (/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(override)) return override
    const saved = typeof settings?.voice === 'string' ? settings.voice.trim() : ''
    if (/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(saved)) return saved
    return 'Fenrir'
  },
  synthesizeVoiceWithFallback: h.synthesizeVoiceWithFallback,
  TTS_AI_UNAVAILABLE_CODE: 'tts_ai_unavailable',
  TTS_AI_UNAVAILABLE_MESSAGE: 'The AI key is not available.',
  TTS_PROVIDER_ERROR_CODE: 'tts_provider_error',
  // Mirror of the real `resolveTtsProvider`: ElevenLabs only when
  // the toggle is on AND a key is configured AND a registry voice
  // exists for the gender.
  resolveTtsProvider: (input: {
    elevenLabsConfig: unknown
    elevenLabsVoiceId: string | null
    settings: { tts_enabled?: boolean | null } | null
  }) =>
    input.settings?.tts_enabled === true &&
    input.elevenLabsConfig &&
    input.elevenLabsVoiceId
      ? 'elevenlabs'
      : 'gemini',
  resolveElevenLabsEngine: (
    voices: { voice_id: string; engine: string }[],
    voiceId: string,
  ) => {
    const row = voices.find((v) => v.voice_id === voiceId)
    return row && ['el', 'elpro', 'hailuo', 'cartesia'].includes(row.engine)
      ? row.engine
      : 'el'
  },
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
          // Voice-transcript persist: .update({...}).eq('id', …)
          update: (payload: Record<string, unknown>) => ({
            eq: (col: string, val: unknown) => {
              h.state.messageUpdates.push({ payload, eqCol: col, eqVal: val })
              return Promise.resolve({ error: null })
            },
          }),
        }
        return chain
      }
      // 24h memory (Parts 1 + 5): .eq('conversation_id', …) is
      // honoured, so a row stored for another conversation never
      // loads here — that is the isolation the tests assert.
      if (table === 'conversation_memories') {
        const eqArgs: Record<string, string> = {}
        const chain = {
          select: () => chain,
          eq: (col: string, val: string) => {
            eqArgs[col] = val
            return chain
          },
          maybeSingle: () => {
            h.state.memoryLoads += 1
            const row = h.state.memory
            const match =
              row && eqArgs.conversation_id === row.conversation_id
                ? row
                : null
            return Promise.resolve({ data: match, error: null })
          },
          upsert: (row: Record<string, unknown>) => {
            h.state.savedMemory = row
            return Promise.resolve({ error: null })
          },
        }
        return chain
      }
      // Past (delivered) orders for the memory refresh.
      if (table === 'orders') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.pastOrders, error: null }),
        }
        return chain
      }
      // voice_settings row for the dispatch (TTS toggle + saved
      // provider + saved voice). The default branch below would
      // return the conversation row instead — wrong shape.
      if (table === 'voice_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({ data: h.state.voiceSettings, error: null }),
            }),
          }),
        }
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
  h.state.messageUpdates = []
  h.state.memory = null
  h.state.memoryLoads = 0
  h.state.pastOrders = []
  h.state.savedMemory = null
  h.state.voiceMode = 'automatic'
  h.state.lockedVoice = null
  h.state.lockWrites = []
  h.state.voiceSettings = null
  h.state.registryVoices = []
  h.loadElevenLabsConfig.mockResolvedValue(null)
  h.listElevenLabsVoices.mockImplementation(
    async () => h.state.registryVoices,
  )
  h.createElevenLabsClient.mockReturnValue({})
  h.synthesizeElevenLabsVoiceAsync.mockResolvedValue({
    ok: false,
    code: 'elevenlabs_not_configured',
    message: 'ElevenLabs is not configured.',
  })
  h.waitForElevenLabsTts.mockResolvedValue({
    status: 'completed',
    audioUrl: 'https://elevenlabsofficial.com/audio.mp3',
  })
  h.convertElevenLabsMp3ToVoiceNote.mockResolvedValue({
    ok: true,
    audioUrl: 'https://example.supabase.co/chat-media/el-voice.ogg',
    storagePath: 'acct/el-voice.ogg',
  })
  h.loadChatVoiceSettings.mockImplementation(async () => ({
    mode: h.state.voiceMode,
    lockedVoice: h.state.lockedVoice,
  }))
  // The forced-greeting path writes the voice lock directly (it
  // bypasses `resolveVoiceForReply`, which is what normally writes
  // it). Records the write and applies it to the mocked lock, so a
  // later read sees the forced voice.
  h.saveLockedVoice.mockImplementation(
    async (
      _db: unknown,
      accountId: string,
      conversationId: string,
      voice: string | null,
    ) => {
      h.state.lockWrites.push({ accountId, conversationId, voice })
      h.state.lockedVoice = voice
      return true
    },
  )
  // Mirrors the real `decideVoiceReply` matrix (see `./voice-mode`),
  // including the short-vs-explanatory rule (2026-12-09): in
  // `automatic` mode an explicit request wins, else the reply text
  // decides (short → text, explanatory → voice), else — no reply
  // text — the inbound format decides, exactly as before.
  h.resolveVoiceForReply.mockImplementation(
    async (
      _db: unknown,
      _accountId: string,
      _conversationId: string,
      args: {
        mode: string
        inboundIsVoice: boolean
        replyText?: string | null
        explicitPreference?: 'voice' | 'text' | null
      },
    ) => {
      switch (args.mode) {
        case 'text_only':
          return { sendVoice: false, voiceName: null }
        case 'voice_only':
          return { sendVoice: true, voiceName: 'Fenrir' }
        case 'male':
          return { sendVoice: true, voiceName: 'Fenrir' }
        case 'female':
        case 'random':
          return { sendVoice: true, voiceName: 'Aoede' }
        case 'automatic':
        default:
          if (args.explicitPreference === 'voice') {
            return { sendVoice: true, voiceName: 'Fenrir' }
          }
          if (args.explicitPreference === 'text') {
            return { sendVoice: false, voiceName: null }
          }
          if (args.replyText != null) {
            return isExplanatoryReply(args.replyText)
              ? { sendVoice: true, voiceName: 'Fenrir' }
              : { sendVoice: false, voiceName: null }
          }
          return args.inboundIsVoice
            ? { sendVoice: true, voiceName: 'Fenrir' }
            : { sendVoice: false, voiceName: null }
      }
    },
  )
  // Default: synthesis unavailable → the text fallback path, i.e.
  // today's behaviour for the voice-note tests.
  h.synthesizeVoiceWithFallback.mockResolvedValue({
    ok: false,
    code: 'tts_ai_unavailable',
    message: 'The AI key is not available.',
  })
  h.engineSendMedia.mockResolvedValue({ whatsapp_message_id: 'm-voice' })
  h.engineSendInteractiveButtons.mockResolvedValue({
    whatsapp_message_id: 'm-btn',
  })
  h.engineSendInteractiveList.mockResolvedValue({
    whatsapp_message_id: 'm-list',
  })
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
    id: 'msg-voice-1',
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

  it('does not answer stale text on a non-Gemini provider — sends the couldn\'t-hear fallback', async () => {
    // Default test config is provider 'openai': the voice note cannot
    // be transcribed, so the model must NOT answer the stale text
    // context ('hi') with a "kya chahiye" — the honest fallback goes
    // out instead, asking the customer to type. (Part 2, Gap A.)
    h.latestInboundMessage.mockResolvedValue(voiceRow)
    await dispatchInboundToAiReply(ARGS)

    expect(h.transcribeVoiceNote).not.toHaveBeenCalled()
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: VOICE_TRANSCRIPTION_FALLBACK,
      }),
    )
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

  it('acts on a voice order: the transcript + verified price reach the model, and the reply confirms it', async () => {
    // The reported bug: a voice note saying "mujhe ye lena hai" got a
    // reply that ignored the order and asked "kya chahiye". The
    // dispatch must hand the model the order as the latest user turn,
    // grounded in the verified price list — and send the model's
    // confirming reply, never a generic fallback.
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.latestInboundMessage.mockResolvedValue(voiceRow)
    h.transcribeVoiceNote.mockResolvedValue('mujhe TikTok 1000 Likes lena hai')
    h.generateReply.mockResolvedValue({
      text: 'Ji, TikTok 1000 Likes Rs 150 mein mil jayenge. Apna TikTok link bhej dein?',
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)

    expect(h.generateReply).toHaveBeenCalledTimes(1)
    const generateArgs = h.generateReply.mock.calls[0][0]
    expect(generateArgs.messages.at(-1)).toEqual({
      role: 'user',
      content: '[Voice message] mujhe TikTok 1000 Likes lena hai',
    })
    // Verified price grounding: the model sees the real Rs 150 price
    // for the service the voice note named.
    expect(generateArgs.systemPrompt).toContain('TikTok 1000 Likes')
    expect(generateArgs.systemPrompt).toContain('150')
    // The reply confirms the order — never a "kya chahiye" fallback.
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: 'Ji, TikTok 1000 Likes Rs 150 mein mil jayenge. Apna TikTok link bhej dein?',
      }),
    )
    expect(h.engineSendText).not.toHaveBeenCalledWith(
      expect.objectContaining({ text: VOICE_TRANSCRIPTION_FALLBACK }),
    )
    expect(h.engineSendText).not.toHaveBeenCalledWith(
      expect.objectContaining({ text: PINNED_ON_HANDOFF_FALLBACK }),
    )
  })

  it('persists the transcript onto the audio message row for the next turn', async () => {
    // Part 2, Gap B: without the persist the voice turn vanishes from
    // the next turn's context and the bot re-asks "kya chahiye".
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.latestInboundMessage.mockResolvedValue(voiceRow)
    h.transcribeVoiceNote.mockResolvedValue('mujhe TikTok 1000 Likes lena hai')
    await dispatchInboundToAiReply(ARGS)

    expect(h.state.messageUpdates).toContainEqual(
      expect.objectContaining({
        payload: {
          content_text: '[Voice message] mujhe TikTok 1000 Likes lena hai',
        },
        eqCol: 'id',
        eqVal: 'msg-voice-1',
      }),
    )
  })

  it('does not re-transcribe a voice note whose transcript is already persisted', async () => {
    // A re-dispatch of the same message: the row now carries the
    // transcript as content_text, so pendingVoice stays null and the
    // stored transcript (already in the text context) is used.
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.latestInboundMessage.mockResolvedValue({
      ...voiceRow,
      content_text: '[Voice message] mujhe TikTok 1000 Likes lena hai',
    })
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'hi' },
      {
        role: 'user',
        content: '[Voice message] mujhe TikTok 1000 Likes lena hai',
      },
    ])
    await dispatchInboundToAiReply(ARGS)

    expect(h.transcribeVoiceNote).not.toHaveBeenCalled()
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    const generateArgs = h.generateReply.mock.calls[0][0]
    expect(generateArgs.messages.at(-1)).toEqual({
      role: 'user',
      content: '[Voice message] mujhe TikTok 1000 Likes lena hai',
    })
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
    expect(PINNED_ON_HANDOFF_FALLBACK).not.toContain(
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

  it('MEMORY GUARD: with stored details, a marker-only handoff references them instead of re-asking "kya chahiye"', async () => {
    // The one re-ask hole in the dispatcher: the pinned-on fallback
    // is a hardcoded "aapko exactly kya chahiye?" ask, sent when the
    // model returns only [[HANDOFF]] — even though the 24h memory
    // was loaded before the model call and already records the need.
    // A section-managed reply (same dispatcher) hit this whenever
    // the model handed off. With memory, the fallback must name the
    // stored service and only ask to confirm proceeding.
    pinnedConv()
    h.state.memory = {
      conversation_id: 'conv-1',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      summary:
        'Latest request: mujhe TikTok 1000 Likes chahiye\n' +
        'Details already given: TikTok 1000 Likes x1000 @ Rs 150',
      updated_at: '2026-12-09T10:00:00.000Z',
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    }
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: expect.stringContaining('TikTok 1000 Likes x1000'),
      }),
    )
    expect(h.engineSendText).not.toHaveBeenCalledWith(
      expect.objectContaining({ text: PINNED_ON_HANDOFF_FALLBACK }),
    )
    const sent = h.engineSendText.mock.calls[0][0].text as string
    expect(sent).not.toMatch(/kya chahiye/i)
    expect(sent).not.toMatch(/Rs\s*\d/)
    expect(h.state.updates).toHaveLength(0)
    expect(h.state.updatePayload).toBeNull()
  })

  it('MEMORY GUARD: with only a latest request stored, the fallback quotes it instead of re-asking', async () => {
    pinnedConv()
    h.state.memory = {
      conversation_id: 'conv-1',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      summary:
        'Latest request: mujhe TikTok likes chahiye, price bata dein',
      updated_at: '2026-12-09T10:00:00.000Z',
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    }
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    const sent = h.engineSendText.mock.calls[0][0].text as string
    expect(sent).toContain('mujhe TikTok likes chahiye, price bata dein')
    expect(sent).not.toMatch(/kya chahiye/i)
    expect(h.engineSendText).not.toHaveBeenCalledWith(
      expect.objectContaining({ text: PINNED_ON_HANDOFF_FALLBACK }),
    )
  })

  it('STALE-CONTEXT (2026-12-10): a marker-only handoff quotes the ACTUAL latest question, never the stale stored request', async () => {
    // Live case, conversation 4d0cb6c7 ("Hacker Net"): the stored
    // memory's latest request was still the previous message
    // "Mashallah 🔥" — the memory refresh lands AFTER the reply —
    // while the triggering inbound asked whether a permanently
    // banned Facebook ID can be recovered. The model returned only
    // [[HANDOFF]] (4 completion tokens) and the fallback quoted the
    // OLD message. The actual latest inbound must win.
    pinnedConv()
    h.state.memory = {
      conversation_id: 'conv-1',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      summary: 'Latest request: Mashallah 🔥',
      updated_at: '2026-12-10T13:10:53.000Z',
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    }
    h.latestInboundMessage.mockResolvedValue({
      id: 'wamid.inbound-1',
      content_type: 'text',
      content_text:
        "Dear muje ap ye btao k fb ki Meri khud ki I'd permanent ban ho Gai h wo recover ho sakti h kia ??",
      media_url: null,
      media_type: null,
      created_at: '2026-12-10T13:11:42.000Z',
    })
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    const sent = h.engineSendText.mock.calls[0][0].text as string
    expect(sent).toContain('permanent ban')
    expect(sent).toContain('recover ho sakti h kia')
    expect(sent).not.toContain('Mashallah')
    expect(h.engineSendText).not.toHaveBeenCalledWith(
      expect.objectContaining({ text: PINNED_ON_HANDOFF_FALLBACK }),
    )
    expect(h.state.updates).toHaveLength(0)
    expect(h.state.updatePayload).toBeNull()
  })

  it('STALE-CONTEXT (2026-12-10): a bare-greeting latest inbound still uses the stored-memory details path', async () => {
    pinnedConv()
    h.state.memory = {
      conversation_id: 'conv-1',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      summary:
        'Latest request: mujhe TikTok 1000 Likes chahiye\n' +
        'Details already given: TikTok 1000 Likes x1000 @ Rs 150',
      updated_at: '2026-12-09T10:00:00.000Z',
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    }
    h.latestInboundMessage.mockResolvedValue({
      id: 'wamid.inbound-1',
      content_type: 'text',
      content_text: 'salam',
      media_url: null,
      media_type: null,
      created_at: '2026-12-10T13:11:42.000Z',
    })
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    const sent = h.engineSendText.mock.calls[0][0].text as string
    expect(sent).toContain('TikTok 1000 Likes x1000')
    expect(sent).toContain('confirm kar dein')
    expect(sent).not.toMatch(/kya chahiye/i)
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

describe('dispatchInboundToAiReply — 24h memory + deal memory (Parts 1 + 5)', () => {
  function storedMemory(overrides: Record<string, unknown> = {}) {
    return {
      conversation_id: 'conv-1',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      summary:
        'Latest request: mujhe TikTok 1000 Likes chahiye\n' +
        'Details already given: TikTok 1000 Likes x1000 @ Rs 150\n' +
        'Past deal: TikTok 1000 Likes — Rs 150 (delivered 2026-12-05)',
      updated_at: '2026-12-09T10:00:00.000Z',
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      ...overrides,
    }
  }

  function systemPromptOfFirstCall(): string {
    return h.generateReply.mock.calls[0][0].systemPrompt as string
  }

  it('a returning customer with memory gets the stored details — no "kya chahiye" re-ask', async () => {
    h.state.memory = storedMemory()
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'mujhe dobara wahi chahiye' },
    ])
    await dispatchInboundToAiReply(ARGS)
    const systemPrompt = systemPromptOfFirstCall()
    expect(systemPrompt).toContain('Conversation memory (last 24h)')
    expect(systemPrompt).toContain('TikTok 1000 Likes x1000 @ Rs 150')
    expect(systemPrompt).toContain(
      'Past deal: TikTok 1000 Likes — Rs 150 (delivered 2026-12-05)',
    )
    expect(systemPrompt).toContain(
      'never ask again for details already in the memory',
    )
    expect(systemPrompt).toContain('returning customer, not a stranger')
    expect(systemPrompt).toContain(
      'do not restart the conversation from "kya chahiye"',
    )
    // The reply went out, and the memory was refreshed afterwards
    // (fire-and-forget) with the new turns + past deals.
    await vi.waitFor(() =>
      expect(h.state.savedMemory).not.toBeNull(),
    )
    expect(String(h.state.savedMemory?.summary)).toContain(
      'TikTok 1000 Likes',
    )
  })

  it('expired memory is ignored — the prompt carries none of the stored details', async () => {
    h.state.memory = storedMemory({
      expires_at: new Date(Date.now() - 1000).toISOString(),
    })
    await dispatchInboundToAiReply(ARGS)
    const systemPrompt = systemPromptOfFirstCall()
    expect(systemPrompt).not.toContain('Conversation memory (last 24h)')
    expect(systemPrompt).not.toContain('TikTok 1000 Likes x1000 @ Rs 150')
    expect(systemPrompt).not.toContain('Past deal: TikTok 1000 Likes')
  })

  it('never loads another conversation’s memory (isolation)', async () => {
    h.state.memory = storedMemory({
      conversation_id: 'conv-OTHER',
      summary:
        'Details already given: CapCut Pro Android (Monthly) @ Rs 1500',
    })
    await dispatchInboundToAiReply(ARGS)
    const systemPrompt = systemPromptOfFirstCall()
    expect(systemPrompt).not.toContain('Conversation memory (last 24h)')
    expect(systemPrompt).not.toContain('CapCut Pro Android')
  })

  it('still replies with no memory at all (today’s behaviour, unchanged)', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(systemPromptOfFirstCall()).not.toContain(
      'Conversation memory (last 24h)',
    )
  })

  it('section-manage pin: the 24h memory is loaded BEFORE the model call', async () => {
    // The section-manage route sends every reply through this same
    // dispatcher, so this ordering is what keeps a section-managed
    // reply from re-asking "kya chahiye" for a need the chat already
    // states: the memory must be in the prompt before the model
    // runs, not loaded after it (or never).
    h.state.memory = storedMemory()
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'mujhe dobara wahi chahiye' },
    ])
    h.generateReply.mockImplementationOnce(async () => {
      expect(h.state.memoryLoads).toBeGreaterThan(0)
      return { text: 'Hello!', handoff: false }
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(systemPromptOfFirstCall()).toContain('TikTok 1000 Likes x1000 @ Rs 150')
  })
})

describe('dispatchInboundToAiReply — voice-synthesis throw (2026-12-09 outage)', () => {
  // Outage evidence (live DB, 2026-12-09): the Ali chat's voice mode
  // was 'female' (always voice, Aoede) from 09:38 PKT; the model ran
  // for four inbounds (12:29:46 75 tok, 12:33:41 4 tok, 12:33:51
  // 81 tok, 13:10:02 4 tok) but NO reply went out; at 13:19:23 the
  // mode was switched to 'text_only' and text replies resumed at
  // once (13:19:56, 13:20:42). The failure therefore sat inside the
  // voice block — the one step text_only skips. The voice block's
  // contract was "synthesis failure falls back to text, except in
  // voice_only mode", but it only held for `{ ok: false }` results:
  // a THROWING synthesis escaped to the outer catch and the reply
  // vanished with only a generic 'dispatch failed' line.
  //
  // TEXT-ONLY policy (2026-12-09, user decision) supersedes the
  // voice block entirely: the AI never synthesises, so there is no
  // throw to catch and no voice_only silence — every reply is text.
  // These tests pin that the synthesis helper is never reached,
  // and that the text reply is never lost, in every mode.
  it('female mode + throwing TTS synthesis → synthesis never reached, text reply sent', async () => {
    h.state.voiceMode = 'female'
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.synthesizeVoiceWithFallback.mockRejectedValue(
      new Error('chat-media upload failed: fetch failed'),
    )
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy: the synthesis helper is never called, so a
    // throwing TTS cannot cost the customer their reply — and no
    // 'voice synthesis threw' line is logged either.
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    expect(err).not.toHaveBeenCalledWith(
      expect.stringContaining('voice synthesis threw'),
      expect.any(Error),
    )
    err.mockRestore()
  })

  it('female mode + ok:false synthesis still sends the text reply', async () => {
    h.state.voiceMode = 'female'
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.synthesizeVoiceWithFallback.mockResolvedValue({
      ok: false,
      code: 'tts_provider_error',
      message: 'Gemini TTS failed (HTTP 429).',
    })
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy: the synthesis helper is never called, so
    // the ok:false result is never produced — the reply is text.
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('female mode + working TTS → TEXT, not a voice note', async () => {
    h.state.voiceMode = 'female'
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.synthesizeVoiceWithFallback.mockResolvedValue({
      ok: true,
      audioUrl: 'https://example.supabase.co/chat-media/tts-voice.ogg',
      storagePath: 'acct/tts-voice.ogg',
    })
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy: even a working TTS is never used for an AI
    // reply — the reply goes out as text.
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('voice_only mode + throwing TTS synthesis → TEXT, reply never kept unsent', async () => {
    h.state.voiceMode = 'voice_only'
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.synthesizeVoiceWithFallback.mockRejectedValue(
      new Error('chat-media upload failed: fetch failed'),
    )
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy: voice_only no longer keeps an AI reply
    // unsent — the reply goes out as text like every other mode.
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    err.mockRestore()
  })

  it('a newer-inbound drop is logged, never silent', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-2' }]
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('newer inbound'),
      expect.objectContaining({ conversationId: 'conv-1' }),
    )
    warn.mockRestore()
  })

  it('a refused counter bump is logged, never silent', async () => {
    h.state.claim = false
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('bump_ai_reply_count'),
      expect.objectContaining({ conversationId: 'conv-1' }),
    )
    warn.mockRestore()
  })
})

describe('dispatchInboundToAiReply — short-vs-explanatory voice rule (2026-12-09)', () => {
  // SUPERSEDED 2026-12-09 (user decision): the short→text /
  // long→voice rule no longer applies to AI replies — they are
  // TEXT ONLY, always. The tests below pin that the dispatcher
  // never consults the voice resolver and never synthesises, no
  // matter the reply length, the per-chat mode, or an explicit
  // "Voice karo". The voice-mode module is mocked in this file, so
  // the mirror in beforeEach carries the old rule — these tests pin
  // that the dispatcher never reaches it.
  const LONG_EXPLANATION =
    'Ji bilkul, order karne ke liye pehle aap apna TikTok link bhej dein, phir payment JazzCash se kar dein, uske baad hum aapka order 24 ghante ke andar complete kar denge aur aapko screenshot bhi bhej denge.'
  const voiceRow = {
    id: 'msg-voice-1',
    content_type: 'audio',
    content_text: null,
    media_url: 'https://example.supabase.co/voice.ogg',
    media_type: 'audio/ogg; codecs=opus',
  }

  it('automatic + text inbound + short reply → text, synthesis never attempted', async () => {
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy (2026-12-09): the AI never consults the
    // voice resolver — no voice decision is made for an AI reply.
    expect(h.resolveVoiceForReply).not.toHaveBeenCalled()
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('automatic + voice inbound + short reply → text, not voice', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.latestInboundMessage.mockResolvedValue(voiceRow)
    h.transcribeVoiceNote.mockResolvedValue('price kya hai')
    await dispatchInboundToAiReply(ARGS)
    // The old behaviour would have voiced 'Hello!' back; the rule
    // sends a one-liner as text even to a voice note.
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('automatic + text inbound + explanatory reply → TEXT, synthesis never attempted', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.generateReply.mockResolvedValue({ text: LONG_EXPLANATION, handoff: false })
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy (2026-12-09): a long/explanatory reply goes
    // out as text — the short→text / long→voice rule is superseded
    // for AI replies. No TTS call is ever made.
    expect(h.resolveVoiceForReply).not.toHaveBeenCalled()
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: LONG_EXPLANATION }),
    )
  })

  it('explicit voice request in the latest turn → TEXT, not voice', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'voice mein bolo, price kya hai' },
    ])
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy (2026-12-09): even an explicit "voice mein
    // bolo" gets a text reply — the AI never sends a voice note.
    expect(h.resolveVoiceForReply).not.toHaveBeenCalled()
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('explicit text request in the latest turn → text, resolver never consulted', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'likh ke bhejo, price kya hai' },
    ])
    h.generateReply.mockResolvedValue({ text: LONG_EXPLANATION, handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.resolveVoiceForReply).not.toHaveBeenCalled()
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: LONG_EXPLANATION }),
    )
  })

  it('automatic + explanatory reply + throwing TTS synthesis → synthesis never reached, text sent', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.generateReply.mockResolvedValue({ text: LONG_EXPLANATION, handoff: false })
    h.synthesizeVoiceWithFallback.mockRejectedValue(
      new Error('chat-media upload failed: fetch failed'),
    )
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy (2026-12-09): the synthesis helper is never
    // called, so a throwing TTS cannot cost the reply — and no
    // 'voice synthesis threw' line is logged either.
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: LONG_EXPLANATION }),
    )
    expect(err).not.toHaveBeenCalledWith(
      expect.stringContaining('voice synthesis threw'),
      expect.any(Error),
    )
    err.mockRestore()
  })

  it('automatic + explanatory reply → NO synthesis at all (the fast model is composer-only now)', async () => {
    // The 2026-12-09 17:48 incident (slow-model timeout → text
    // fallback) is closed a different way now: the AI never
    // synthesises, so there is no model to be slow. The fast model
    // (gemini-3.1-flash-tts-preview) still serves the owner's manual
    // composer sends — it is simply never reached from an AI reply.
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.generateReply.mockResolvedValue({ text: LONG_EXPLANATION, handoff: false })
    await dispatchInboundToAiReply(ARGS)
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: LONG_EXPLANATION }),
    )
  })

  it('explicit "Voice karo" (the customer\'s exact words) → TEXT, synthesis never attempted', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Voice karo' },
    ])
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy (2026-12-09, user decision): even the exact
    // words "Voice karo" get a text reply. The AI never sends a
    // voice note — voice is owner-manual only.
    expect(h.resolveVoiceForReply).not.toHaveBeenCalled()
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('a would-be 404 on the fast model is never reached — text, no retry', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.generateReply.mockResolvedValue({ text: LONG_EXPLANATION, handoff: false })
    h.synthesizeVoiceWithFallback
      .mockResolvedValueOnce({
        ok: false,
        code: 'tts_provider_error',
        message: 'Gemini TTS failed (HTTP 404): model not found.',
      })
      .mockResolvedValueOnce({
        ok: true,
        audioUrl: 'https://example.supabase.co/chat-media/tts-voice.ogg',
        storagePath: 'acct/tts-voice.ogg',
      })
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy: no synthesis is attempted, so there is no
    // 404 and no retry — the reply is text on the first pass.
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: LONG_EXPLANATION }),
    )
  })

  it('a would-be fast-model timeout is never reached — text, no retry', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.generateReply.mockResolvedValue({ text: LONG_EXPLANATION, handoff: false })
    h.synthesizeVoiceWithFallback.mockResolvedValue({
      ok: false,
      code: 'tts_provider_timeout',
      message: 'Gemini TTS timed out while generating the voice note — try again.',
    })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await dispatchInboundToAiReply(ARGS)
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: LONG_EXPLANATION }),
    )
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    err.mockRestore()
  })

  it('female mode + explanatory reply → TEXT (the per-chat mode no longer voices AI replies)', async () => {
    h.state.voiceMode = 'female'
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.generateReply.mockResolvedValue({ text: LONG_EXPLANATION, handoff: false })
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy: the per-chat voice mode now drives only the
    // owner's manual composer sends, never an AI reply.
    expect(h.resolveVoiceForReply).not.toHaveBeenCalled()
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: LONG_EXPLANATION }),
    )
  })

  it('voice_only mode + explanatory reply → TEXT, never silence', async () => {
    h.state.voiceMode = 'voice_only'
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.generateReply.mockResolvedValue({ text: LONG_EXPLANATION, handoff: false })
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy: voice_only no longer keeps an AI reply
    // unsent — the reply goes out as text like every other mode.
    expect(h.resolveVoiceForReply).not.toHaveBeenCalled()
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: LONG_EXPLANATION }),
    )
  })
})

describe('dispatchInboundToAiReply — ElevenLabs voice replies', () => {
  // TEXT-ONLY policy (2026-12-09, user decision) supersedes this
  // block's original contract: the AI never synthesises, so the
  // ElevenLabs async path is never queued, polled, or converted
  // for an AI reply. ElevenLabs remains the voice provider for the
  // OWNER's manual composer sends — these tests pin that the AI
  // dispatcher never reaches it. (The original contract is kept
  // below for context: ElevenLabs was the PRIMARY voice provider
  // when configured, and its outage contract — throw / { ok: false }
  // → text fallback, except voice_only — had to hold at every step
  // of the async path: queue failure, job failure, poll-deadline
  // expiry, and a throwing MP3→Ogg convert.)
  function enableElevenLabs() {
    h.state.voiceSettings = {
      tts_enabled: true,
      tts_provider: 'gemini',
      voice_clone_status: 'none',
      clone_sample_url: null,
      voice: 'Fenrir',
    }
    h.loadElevenLabsConfig.mockResolvedValue({
      apiKey: 'el-test-key',
      baseUrl: 'https://elevenlabsofficial.com',
    })
    h.state.registryVoices = [
      {
        id: 'row-f',
        account_id: 'acct-1',
        gender: 'female',
        voice_id: 'el-voice-f',
        engine: 'el',
        label: null,
        is_default: true,
        created_at: '2026-12-09T00:00:00.000Z',
        updated_at: '2026-12-09T00:00:00.000Z',
      },
      {
        id: 'row-m',
        account_id: 'acct-1',
        gender: 'male',
        voice_id: 'el-voice-m',
        engine: 'el',
        label: null,
        is_default: true,
        created_at: '2026-12-09T00:00:00.000Z',
        updated_at: '2026-12-09T00:00:00.000Z',
      },
    ]
    h.loadAiConfig.mockResolvedValue(geminiConfig())
  }

  it('female mode + ElevenLabs configured → TEXT, ElevenLabs never queued', async () => {
    enableElevenLabs()
    h.state.voiceMode = 'female'
    h.synthesizeElevenLabsVoiceAsync.mockResolvedValue({
      ok: true,
      taskId: 'task-1',
    })
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy (2026-12-09): an AI reply never synthesises,
    // so the ElevenLabs async path is never queued, polled, or
    // converted — even when ElevenLabs is fully configured. The
    // ElevenLabs integration still serves the owner's manual
    // composer sends.
    expect(h.resolveVoiceForReply).not.toHaveBeenCalled()
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled()
    expect(h.waitForElevenLabsTts).not.toHaveBeenCalled()
    expect(h.convertElevenLabsMp3ToVoiceNote).not.toHaveBeenCalled()
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('female mode + throwing ElevenLabs queue → never queued, text sent, no error logged', async () => {
    enableElevenLabs()
    h.state.voiceMode = 'female'
    h.synthesizeElevenLabsVoiceAsync.mockRejectedValue(
      new Error('ElevenLabs request timed out.'),
    )
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await dispatchInboundToAiReply(ARGS)
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    expect(err).not.toHaveBeenCalledWith(
      expect.stringContaining('voice synthesis threw'),
      expect.any(Error),
    )
    err.mockRestore()
  })

  it('female mode + ok:false ElevenLabs queue still sends the text reply', async () => {
    enableElevenLabs()
    h.state.voiceMode = 'female'
    h.synthesizeElevenLabsVoiceAsync.mockResolvedValue({
      ok: false,
      code: 'elevenlabs_credits_exhausted',
      message: 'Not enough ElevenLabs credits for this generation.',
    })
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy: the async path is never entered, so the
    // ok:false queue result is never produced — the reply is text.
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled()
    expect(h.waitForElevenLabsTts).not.toHaveBeenCalled()
    expect(h.convertElevenLabsMp3ToVoiceNote).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('female mode + failed ElevenLabs job still sends the text reply', async () => {
    enableElevenLabs()
    h.state.voiceMode = 'female'
    h.synthesizeElevenLabsVoiceAsync.mockResolvedValue({
      ok: true,
      taskId: 'task-1',
    })
    h.waitForElevenLabsTts.mockResolvedValue({
      status: 'failed',
      error: 'ElevenLabs generation failed.',
    })
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy: the async path is never entered, so the
    // failed job is never polled — the reply is text.
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled()
    expect(h.waitForElevenLabsTts).not.toHaveBeenCalled()
    expect(h.convertElevenLabsMp3ToVoiceNote).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('female mode + poll deadline expiry still sends the text reply', async () => {
    enableElevenLabs()
    h.state.voiceMode = 'female'
    h.synthesizeElevenLabsVoiceAsync.mockResolvedValue({
      ok: true,
      taskId: 'task-1',
    })
    // The job may still be processing — the dispatch must not
    // outlive the webhook route, so it falls back to text.
    h.waitForElevenLabsTts.mockResolvedValue({ status: 'unknown' })
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy: the async path is never entered, so there
    // is no poll to expire — the reply is text.
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled()
    expect(h.waitForElevenLabsTts).not.toHaveBeenCalled()
    expect(h.convertElevenLabsMp3ToVoiceNote).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('female mode + throwing MP3→Ogg convert → convert never reached, text sent', async () => {
    enableElevenLabs()
    h.state.voiceMode = 'female'
    h.synthesizeElevenLabsVoiceAsync.mockResolvedValue({
      ok: true,
      taskId: 'task-1',
    })
    h.convertElevenLabsMp3ToVoiceNote.mockRejectedValue(
      new Error('storage upload threw'),
    )
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy: the convert step is never reached, so a
    // throwing convert cannot cost the reply.
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled()
    expect(h.convertElevenLabsMp3ToVoiceNote).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    expect(err).not.toHaveBeenCalledWith(
      expect.stringContaining('voice synthesis threw'),
      expect.any(Error),
    )
    err.mockRestore()
  })

  it('voice_only mode + throwing ElevenLabs queue → TEXT, reply never kept unsent', async () => {
    enableElevenLabs()
    h.state.voiceMode = 'voice_only'
    h.synthesizeElevenLabsVoiceAsync.mockRejectedValue(
      new Error('ElevenLabs request timed out.'),
    )
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy: voice_only no longer keeps an AI reply
    // unsent — the reply goes out as text like every other mode.
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    err.mockRestore()
  })

  it('empty registry → TEXT, no synthesis on any path', async () => {
    enableElevenLabs()
    h.state.registryVoices = []
    h.state.voiceMode = 'female'
    h.synthesizeVoiceWithFallback.mockResolvedValue({
      ok: true,
      audioUrl: 'https://example.supabase.co/chat-media/tts-voice.ogg',
      storagePath: 'acct/tts-voice.ogg',
    })
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy: with an empty registry there is no
    // ElevenLabs voice to use — and the Gemini fallback path is
    // never reached either, because AI replies are text only.
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled()
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('no ElevenLabs key → TEXT, no synthesis on any path', async () => {
    h.state.voiceSettings = {
      tts_enabled: true,
      tts_provider: 'gemini',
      voice_clone_status: 'none',
      clone_sample_url: null,
      voice: 'Fenrir',
    }
    h.state.voiceMode = 'female'
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.synthesizeVoiceWithFallback.mockResolvedValue({
      ok: true,
      audioUrl: 'https://example.supabase.co/chat-media/tts-voice.ogg',
      storagePath: 'acct/tts-voice.ogg',
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled()
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('the voice resolver is never called — no lock passthrough for AI replies', async () => {
    enableElevenLabs()
    h.state.voiceMode = 'female'
    h.state.lockedVoice = 'Aoede'
    h.synthesizeElevenLabsVoiceAsync.mockResolvedValue({
      ok: true,
      taskId: 'task-1',
    })
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy: the resolver is never consulted for an AI
    // reply, so the loaded lock is never passed through — and no
    // new lock is written either.
    expect(h.resolveVoiceForReply).not.toHaveBeenCalled()
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    expect(h.state.lockWrites).toEqual([])
  })

  it('no ElevenLabs poll happens at all — the async path is never entered', async () => {
    enableElevenLabs()
    h.state.voiceMode = 'female'
    h.synthesizeElevenLabsVoiceAsync.mockResolvedValue({
      ok: true,
      taskId: 'task-1',
    })
    await dispatchInboundToAiReply(ARGS)
    // TEXT-ONLY policy: the async path is never entered, so there
    // is no poll and no deadline to bound — the reply is text on
    // the first pass, well inside the route budget.
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled()
    expect(h.waitForElevenLabsTts).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })
})

describe('dispatchInboundToAiReply — forced welcome "Baat Krein" greeting (2026-12-09)', () => {
  // TEXT-ONLY policy (2026-12-09, user decision) supersedes the
  // voice greeting: the webhook still dispatches the tap here with
  // a forced greeting (see `forcedVoiceGreeting`) — no model call,
  // no voice-mode decision — but the greeting now goes out as TEXT,
  // with no voice lock written. (Whether the "Baat Krein" tap
  // should stay voice as an exception is an open question for the
  // user — this is the one AI voice note the policy removes that
  // he explicitly ordered as voice on 2026-12-09 17:09 PKT.)
  const MALE_GREETING =
    'Assalam-o-Alaikum, kya haal hai? Haan sir, kis cheez ke baare mein help chahiye?'
  const FEMALE_GREETING =
    'Assalam-o-Alaikum, kya haal hai? Haan ji, kis cheez ke baare mein help chahiye?'

  function workingTts() {
    h.synthesizeVoiceWithFallback.mockResolvedValue({
      ok: true,
      audioUrl: 'https://example.supabase.co/chat-media/tts-voice.ogg',
      storagePath: 'acct/tts-voice.ogg',
    })
  }

  function forcedMaleArgs() {
    return {
      ...ARGS,
      forcedVoiceGreeting: { text: MALE_GREETING, voiceName: 'Fenrir' },
    }
  }

  it('sends the male greeting as TEXT (never a voice note) and never calls the model', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    workingTts()
    await dispatchInboundToAiReply(forcedMaleArgs())
    // TEXT-ONLY policy (2026-12-09): the forced welcome greeting
    // goes out as TEXT too — the AI never sends a voice note, not
    // even for the "Baat Krein" tap.
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.retrieveKnowledge).not.toHaveBeenCalled()
    expect(h.getStorePrices).not.toHaveBeenCalled()
    expect(h.resolveVoiceForReply).not.toHaveBeenCalled()
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: MALE_GREETING,
      }),
    )
    // No voice lock is written — the greeting's gender is not
    // carried into later replies (there are no voice replies).
    expect(h.state.lockWrites).toEqual([])
  })

  it('sends the female greeting as TEXT, never "sir"', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    workingTts()
    await dispatchInboundToAiReply({
      ...ARGS,
      forcedVoiceGreeting: { text: FEMALE_GREETING, voiceName: 'Aoede' },
    })
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: FEMALE_GREETING,
      }),
    )
    const sent = h.engineSendText.mock.calls[0][0] as { text: string }
    expect(sent.text).not.toContain('sir')
    expect(h.state.lockWrites).toEqual([])
  })

  it('unknown gender (no voiceName) sends the neutral "ji" greeting as TEXT', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    workingTts()
    await dispatchInboundToAiReply({
      ...ARGS,
      forcedVoiceGreeting: { text: FEMALE_GREETING },
    })
    // TEXT-ONLY policy: no voice is resolved at all — the greeting
    // goes out as text, and no lock is written.
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: FEMALE_GREETING,
      }),
    )
    expect(h.state.lockWrites).toEqual([])
  })

  it('a throwing TTS synthesis is never reached — the greeting goes out as text', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.synthesizeVoiceWithFallback.mockRejectedValue(
      new Error('chat-media upload failed: fetch failed'),
    )
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await dispatchInboundToAiReply(forcedMaleArgs())
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: MALE_GREETING,
      }),
    )
    // TEXT-ONLY policy: no voice lock is written — there is no
    // voice reply to carry the greeting's gender into.
    expect(h.state.lockWrites).toEqual([])
    err.mockRestore()
  })

  it('an ok:false synthesis still sends the greeting as text', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.synthesizeVoiceWithFallback.mockResolvedValue({
      ok: false,
      code: 'tts_provider_error',
      message: 'Gemini TTS failed (HTTP 429).',
    })
    await dispatchInboundToAiReply(forcedMaleArgs())
    // TEXT-ONLY policy: the synthesis helper is never called, so
    // the ok:false result is never produced — the greeting is text.
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: MALE_GREETING,
      }),
    )
  })

  it('voice_only mode still falls back to text on the forced path (never silence)', async () => {
    h.state.voiceMode = 'voice_only'
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    h.synthesizeVoiceWithFallback.mockRejectedValue(new Error('boom'))
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await dispatchInboundToAiReply(forcedMaleArgs())
    // TEXT-ONLY policy: the synthesis helper is never called, so
    // there is no throw to fall back from — the greeting is text.
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: MALE_GREETING,
      }),
    )
    err.mockRestore()
  })

  it('does not touch the per-chat voice mode — and writes no lock', async () => {
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    workingTts()
    await dispatchInboundToAiReply(forcedMaleArgs())
    // Mode still reads back 'automatic' (the mock loader's state is
    // untouched) and the mode decision was bypassed entirely.
    // TEXT-ONLY policy: no voice lock is written either — the
    // greeting goes out as text.
    expect(h.state.voiceMode).toBe('automatic')
    expect(h.resolveVoiceForReply).not.toHaveBeenCalled()
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: MALE_GREETING }),
    )
    expect(h.state.lockWrites).toEqual([])
  })

  it('still stands down when a human agent owns the thread (no pin)', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-1',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    workingTts()
    await dispatchInboundToAiReply(forcedMaleArgs())
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.lockWrites).toEqual([])
  })

  it('still stands down when an active message-level automation exists (no pin)', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    workingTts()
    await dispatchInboundToAiReply(forcedMaleArgs())
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.lockWrites).toEqual([])
  })

  it('replies in a pinned-on chat despite an assigned agent (the new-customer auto-pin case)', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
      ai_autoreply_override: true,
    }
    h.loadAiConfig.mockResolvedValue(geminiConfig())
    workingTts()
    await dispatchInboundToAiReply(forcedMaleArgs())
    // TEXT-ONLY policy: the pinned-on reply is text, not a voice
    // note — the greeting still goes out, just as text.
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: MALE_GREETING,
      }),
    )
  })
})
