import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AiConfig } from './types'

// Focused dispatcher tests for the AI interactive output path
// (see `./interactive-reply`). The model call is mocked at the
// `runHeadTask` seam; Meta sends are mocked; nothing here touches
// a real customer, a real database, or a real TTS provider.

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  runHeadTask: vi.fn(),
  loadKeyPool: vi.fn(),
  engineSendText: vi.fn(),
  engineSendMedia: vi.fn(),
  engineSendInteractiveButtons: vi.fn(),
  engineSendInteractiveList: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  isSupportConversation: vi.fn(),
  latestInboundMessage: vi.fn(),
  getStorePrices: vi.fn(),
  loadChatVoiceSettings: vi.fn(),
  loadElevenLabsConfig: vi.fn(),
  listElevenLabsVoices: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    claim: true as boolean,
    rpcError: null as { message: string } | null,
    latestInbound: [] as { message_id: string }[],
    latestInboundRow: null as Record<string, unknown> | null,
    modelText: 'Hello!',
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
vi.mock('./support', () => ({
  isSupportConversation: h.isSupportConversation,
}))
vi.mock('./context', () => ({
  buildConversationContext: h.buildConversationContext,
}))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('./hierarchy', () => ({ runHeadTask: h.runHeadTask }))
vi.mock('./key-pool', () => ({
  loadKeyPool: h.loadKeyPool,
  geminiPoolKeys: () => [],
}))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  engineSendMedia: h.engineSendMedia,
  engineSendInteractiveButtons: h.engineSendInteractiveButtons,
  engineSendInteractiveList: h.engineSendInteractiveList,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}))
vi.mock('./voice-mode', () => ({
  loadChatVoiceSettings: h.loadChatVoiceSettings,
  resolveElevenLabsGenderForMode: () => 'male',
}))
vi.mock('@/lib/elevenlabs/config', () => ({
  loadElevenLabsConfig: h.loadElevenLabsConfig,
}))
vi.mock('@/lib/elevenlabs/voices', () => ({
  listElevenLabsVoices: h.listElevenLabsVoices,
  resolveRegistryVoiceId: () => null,
}))
vi.mock('@/lib/elevenlabs/client', () => ({
  createElevenLabsClient: () => ({}),
}))
vi.mock('@/lib/elevenlabs/tts', () => ({
  synthesizeElevenLabsVoiceAsync: vi.fn(),
  waitForElevenLabsTts: vi.fn(),
  convertElevenLabsMp3ToVoiceNote: vi.fn(),
}))
vi.mock('@/lib/experience/tts', () => ({
  GEMINI_TTS_MODEL: 'gemini-2.5-flash-preview-tts',
  GEMINI_TTS_MODEL_FAST: 'gemini-3.1-flash-tts-preview',
  resolveTtsProvider: () => 'gemini',
  resolveElevenLabsEngine: () => 'el',
  synthesizeVoiceWithFallback: vi.fn(),
  TTS_AI_UNAVAILABLE_CODE: 'tts_ai_unavailable',
  TTS_AI_UNAVAILABLE_MESSAGE: 'The AI key is not available.',
  TTS_PROVIDER_ERROR_CODE: 'tts_provider_error',
  TTS_PROVIDER_TIMEOUT_CODE: 'tts_provider_timeout',
}))
vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/whatsapp/meta-api')>()
  return { ...actual, sendTypingIndicator: h.sendTypingIndicator }
})
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true, remaining: 29, reset: 0, limit: 30 }),
  RATE_LIMITS: { aiAutoReplyAccount: { limit: 30, windowMs: 60_000 } },
}))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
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
      if (table === 'voice_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({ data: null, error: null }),
            }),
          }),
        }
      }
      // conversations (+ any other table the fail-open legs read:
      // sales legs chain .eq().eq(), the memory refresh upserts).
      const fallback = {
        select: () => fallback,
        eq: () => fallback,
        order: () => fallback,
        limit: () => Promise.resolve({ data: [], error: null }),
        in: () => fallback,
        maybeSingle: () =>
          Promise.resolve({ data: h.state.conv, error: null }),
        insert: () => Promise.resolve({ error: null }),
        upsert: () => Promise.resolve({ error: null }),
        update: () => ({
          eq: () =>
            Object.assign(Promise.resolve({ error: null }), {
              is: () => Promise.resolve({ error: null }),
            }),
        }),
      }
      return fallback
    },
    rpc: () =>
      Promise.resolve({ data: h.state.claim, error: h.state.rpcError }),
  }),
}))

import { dispatchInboundToAiReply } from './auto-reply'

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

const RECENT = () => new Date(Date.now() - 60 * 60 * 1000).toISOString()
const STALE = () => new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()

function interactiveReply(intent: string, body: string, extra: unknown) {
  return (
    `${body}\n\n\`\`\`interactive\n` +
    JSON.stringify({ intent, body, ...((extra as object) ?? {}) }) +
    '\n```'
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  }
  h.state.autoResponders = []
  h.state.claim = true
  h.state.rpcError = null
  h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }]
  h.state.latestInboundRow = {
    id: 'msg-1',
    content_type: 'text',
    content_text: 'hi',
    media_url: null,
    media_type: null,
    created_at: RECENT(),
  }
  h.state.modelText = 'Hello!'
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([
    { role: 'user', content: 'hi' },
  ])
  h.retrieveKnowledge.mockResolvedValue([])
  h.runHeadTask.mockImplementation(async () => ({
    text: h.state.modelText,
    handoff: false,
    usage: null,
    provider: 'openai',
    model: 'gpt-test',
  }))
  h.loadKeyPool.mockResolvedValue([])
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
  h.engineSendMedia.mockResolvedValue({ whatsapp_message_id: 'm-media' })
  h.engineSendInteractiveButtons.mockResolvedValue({
    whatsapp_message_id: 'm-btn',
  })
  h.engineSendInteractiveList.mockResolvedValue({
    whatsapp_message_id: 'm-list',
  })
  h.loadAccountMetaCredentials.mockResolvedValue({
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
  })
  h.sendTypingIndicator.mockResolvedValue(undefined)
  h.isSupportConversation.mockResolvedValue(false)
  h.latestInboundMessage.mockImplementation(
    async () => h.state.latestInboundRow,
  )
  h.getStorePrices.mockResolvedValue([
    { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [950] },
  ])
  h.loadChatVoiceSettings.mockResolvedValue({
    mode: 'automatic',
    lockedVoice: null,
  })
  h.loadElevenLabsConfig.mockResolvedValue(null)
  h.listElevenLabsVoices.mockResolvedValue([])
})

describe('dispatchInboundToAiReply — AI interactive replies', () => {
  it('sends service-choice buttons instead of text', async () => {
    h.state.modelText = interactiveReply('service_choice', 'Kaunsi service chahiye?', {
      buttons: [
        { id: 'ai_service_tiktok', title: 'TikTok' },
        { id: 'ai_service_instagram', title: 'Instagram' },
        { id: 'ai_service_youtube', title: 'YouTube' },
      ],
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendInteractiveButtons).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
    const sent = h.engineSendInteractiveButtons.mock.calls[0][0]
    expect(sent.bodyText).toBe('Kaunsi service chahiye?')
    expect(sent.buttons.map((b: { id: string }) => b.id)).toEqual([
      'ai_service_tiktok',
      'ai_service_instagram',
      'ai_service_youtube',
    ])
    expect(sent.conversationId).toBe('conv-1')
  })

  it('sends order-confirm yes/no buttons', async () => {
    h.state.modelText = interactiveReply('order_confirm', 'Order confirm kar dun?', {
      buttons: [
        { id: 'ai_order_confirm_yes', title: 'Yes' },
        { id: 'ai_order_confirm_no', title: 'No' },
      ],
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendInteractiveButtons).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('sends payment-done confirmation buttons', async () => {
    h.state.modelText = interactiveReply('payment_done', 'Payment ho gayi?', {
      buttons: [
        { id: 'ai_payment_done_yes', title: 'Paid' },
        { id: 'ai_payment_done_no', title: 'Not yet' },
      ],
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendInteractiveButtons).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('sends a list message for services_list', async () => {
    h.state.modelText = interactiveReply('services_list', 'Services dekh lein:', {
      button_label: 'Services dekhein',
      sections: [
        {
          title: 'Services',
          rows: [
            { id: 'ai_service_tiktok', title: 'TikTok' },
            { id: 'ai_service_instagram', title: 'Instagram' },
            { id: 'ai_service_youtube', title: 'YouTube' },
            { id: 'ai_service_facebook', title: 'Facebook' },
          ],
        },
      ],
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendInteractiveList).toHaveBeenCalledTimes(1)
    expect(h.engineSendInteractiveButtons).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    const sent = h.engineSendInteractiveList.mock.calls[0][0]
    expect(sent.buttonLabel).toBe('Services dekhein')
    expect(sent.sections[0].rows).toHaveLength(4)
  })

  it('invalid payload → text fallback with the block stripped', async () => {
    h.state.modelText = interactiveReply('service_choice', 'Kaunsi service chahiye?', {
      buttons: [{ id: 'ai_service_made_up', title: 'Made up' }],
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendInteractiveButtons).not.toHaveBeenCalled()
    expect(h.engineSendInteractiveList).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    const sent = h.engineSendText.mock.calls[0][0].text as string
    expect(sent).toBe('Kaunsi service chahiye?')
    expect(sent).not.toContain('interactive')
    expect(sent).not.toContain('ai_service_made_up')
  })

  it('outside the 24h window → plain text, no interactive', async () => {
    h.state.latestInboundRow = {
      ...h.state.latestInboundRow,
      created_at: STALE(),
    }
    h.state.modelText = interactiveReply('service_choice', 'Kaunsi service chahiye?', {
      buttons: [
        { id: 'ai_service_tiktok', title: 'TikTok' },
        { id: 'ai_service_instagram', title: 'Instagram' },
      ],
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendInteractiveButtons).not.toHaveBeenCalled()
    expect(h.engineSendInteractiveList).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.engineSendText.mock.calls[0][0].text).toBe(
      'Kaunsi service chahiye?',
    )
  })

  it('a second block is stripped — only the first interactive is sent', async () => {
    const first = JSON.stringify({
      intent: 'order_confirm',
      body: 'Order confirm kar dun?',
      buttons: [
        { id: 'ai_order_confirm_yes', title: 'Yes' },
        { id: 'ai_order_confirm_no', title: 'No' },
      ],
    })
    const second = JSON.stringify({
      intent: 'payment_done',
      body: 'Payment ho gayi?',
      buttons: [
        { id: 'ai_payment_done_yes', title: 'Paid' },
        { id: 'ai_payment_done_no', title: 'Not yet' },
      ],
    })
    h.state.modelText =
      `Confirm?\n\n\`\`\`interactive\n${first}\n\`\`\`\n\n\`\`\`interactive\n${second}\n\`\`\``
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendInteractiveButtons).toHaveBeenCalledTimes(1)
    const sent = h.engineSendInteractiveButtons.mock.calls[0][0]
    expect(sent.bodyText).toBe('Order confirm kar dun?')
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('forced greeting never produces an interactive, even with a block in its text', async () => {
    const greeting =
      'Assalam-o-Alaikum! Kaunsi service chahiye?\n\n```interactive\n' +
      JSON.stringify({
        intent: 'service_choice',
        body: 'Kaunsi service chahiye?',
        buttons: [{ id: 'ai_service_tiktok', title: 'TikTok' }],
      }) +
      '\n```'
    await dispatchInboundToAiReply({
      ...ARGS,
      forcedVoiceGreeting: { text: greeting },
    })
    expect(h.engineSendInteractiveButtons).not.toHaveBeenCalled()
    expect(h.engineSendInteractiveList).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    // Exact greeting text goes out — the block is NOT parsed out.
    expect(h.engineSendText.mock.calls[0][0].text).toBe(greeting)
  })

  it('plain reply without a block sends text as before', async () => {
    h.state.modelText = 'Ji, TikTok 1000 Likes Rs 950 ke hain.'
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.engineSendText.mock.calls[0][0].text).toBe(
      'Ji, TikTok 1000 Likes Rs 950 ke hain.',
    )
    expect(h.engineSendInteractiveButtons).not.toHaveBeenCalled()
    expect(h.engineSendInteractiveList).not.toHaveBeenCalled()
  })

  it('failed interactive send falls back to the stripped text', async () => {
    h.state.modelText = interactiveReply('order_confirm', 'Order confirm kar dun?', {
      buttons: [
        { id: 'ai_order_confirm_yes', title: 'Yes' },
        { id: 'ai_order_confirm_no', title: 'No' },
      ],
    })
    h.engineSendInteractiveButtons.mockRejectedValueOnce(
      new Error('Meta 400'),
    )
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendInteractiveButtons).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.engineSendText.mock.calls[0][0].text).toBe(
      'Order confirm kar dun?',
    )
  })

  it('the system prompt teaches the model the interactive format', async () => {
    await dispatchInboundToAiReply(ARGS)
    const systemPrompt = h.runHeadTask.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('```interactive')
    expect(systemPrompt).toContain('ai_service_tiktok')
    expect(systemPrompt).toContain('ai_order_confirm_yes')
    expect(systemPrompt).toContain('service_choice')
    // The website-link instruction is still right there next to it.
    expect(systemPrompt).toContain('ah-vision-store.vercel.app')
  })
})
