import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AiConfig } from './types'

// ---------------------------------------------------------------------------
// Website link, spoken AND texted (Part 6) — dispatch-level tests.
//
// The link goes out ONLY when it is relevant (2026-12-09, user
// order — it was attached to every reply): the customer asked for
// the website/link, or they want to browse the full services/prices
// list or place an order themselves on the site. Never as a default
// sign-off, never on confirmations, payment details, short answers,
// order updates, or follow-ups. When it IS relevant the AI must SAY
// TEXT-ONLY policy (2026-12-09) supersedes the voice half of Part 6:
// Meta ignores captions on audio, so a voice reply that mentioned
// the website URL used to get the link as its own short text message
// right after the voice note. AI replies are never voice notes now,
// so that follow-up can never fire — a text reply already carries
// the link inline (nothing extra), and a reply with no website URL
// sends nothing extra.
// ---------------------------------------------------------------------------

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
  synthesizeVoice: vi.fn(),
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
  engineSendMedia: h.engineSendMedia,
  engineSendInteractiveButtons: h.engineSendInteractiveButtons,
  engineSendInteractiveList: h.engineSendInteractiveList,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTypingIndicator: h.sendTypingIndicator,
}))
// The dispatcher throttles on the real in-memory limiter (30/min per
// account); the limiter itself is covered by its own tests — here it
// always allows, so every dispatch reaches the LLM mock.
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true, remaining: 29, reset: 0, limit: 30 }),
  RATE_LIMITS: { aiAutoReplyAccount: { limit: 30, windowMs: 60_000 } },
}))
// Only the voice synthesis is stubbed: everything else in the TTS
// module (voice resolution, constants) stays real.
vi.mock('@/lib/experience/tts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/experience/tts')>()
  return { ...actual, synthesizeVoiceWithFallback: h.synthesizeVoice }
})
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
  replyMentionsWebsite,
  websiteLinkFollowUpText,
  STORE_WEBSITE_URL,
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

function geminiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return aiConfig({
    provider: 'openai_compatible',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    ...overrides,
  })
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
  h.engineSendMedia.mockResolvedValue({ whatsapp_message_id: 'm-audio' })
  h.engineSendInteractiveButtons.mockResolvedValue({
    whatsapp_message_id: 'm-btn',
  })
  h.engineSendInteractiveList.mockResolvedValue({
    whatsapp_message_id: 'm-list',
  })
  h.synthesizeVoice.mockResolvedValue({
    ok: true,
    audioUrl: 'https://example.supabase.co/voice-reply.ogg',
    storagePath: 'voice-reply.ogg',
  })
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

/** Drive one dispatch where the inbound is a voice note. */
async function dispatchVoiceReply(opts: {
  transcript: string
  replyText: string
}) {
  h.loadAiConfig.mockResolvedValue(geminiConfig())
  h.latestInboundMessage.mockResolvedValue({
    content_type: 'audio',
    content_text: null,
    media_url: 'https://example.supabase.co/voice.ogg',
    media_type: 'audio/ogg; codecs=opus',
  })
  h.transcribeVoiceNote.mockResolvedValue(opts.transcript)
  h.generateReply.mockResolvedValue({ text: opts.replyText, handoff: false })
  await dispatchInboundToAiReply(ARGS)
}

describe('website-link instruction (Part 6)', () => {
  it('tells the model to say the website in the reply and put the link in text, never a bare link', async () => {
    await dispatchInboundToAiReply(ARGS)
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('aap hamari website ko visit bhi kar sakte hain')
    expect(systemPrompt).toContain(
      'maine aapko neeche website ki link bhi share kar di hai',
    )
    expect(systemPrompt).toContain(STORE_WEBSITE_URL)
    expect(systemPrompt).toContain('never send a bare link')
    expect(systemPrompt).toContain('never follow a link with a bare "kya chahiye"')
  })

  it('gates the link on relevance — never as a default sign-off (2026-12-09)', async () => {
    await dispatchInboundToAiReply(ARGS)
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('ONLY when it is genuinely useful')
    expect(systemPrompt).toContain('Never add the link as a default sign-off')
    expect(systemPrompt).toContain(
      'never attach it to confirmations, payment details',
    )
  })
})

describe('pinned-on handoff fallback (no link, 2026-12-09)', () => {
  it('asks what they need without attaching the website link', () => {
    expect(PINNED_ON_HANDOFF_FALLBACK).not.toContain(STORE_WEBSITE_URL)
    expect(PINNED_ON_HANDOFF_FALLBACK).toContain(
      'batayein aapko exactly kya chahiye',
    )
  })
})

describe('website-link follow-up on voice replies (Part 6) — TEXT-ONLY supersedes it (2026-12-09)', () => {
  it('an explanatory reply that mentions the website goes out as TEXT with the link in it — no voice note, no separate follow-up', async () => {
    // TEXT-ONLY policy (2026-12-09): AI replies are never voice
    // notes, so the Part 6 follow-up (a separate link text after a
    // voice reply) can never fire — the link is already in the text
    // reply itself. The fixture reply is deliberately EXPLANATORY
    // (>140 speakable chars): under the old short-vs-explanatory
    // rule it would have taken the voice path.
    await dispatchVoiceReply({
      transcript: 'mujhe website dekhni hai',
      replyText:
        'Ji, hamari website par aapko hamari saari services ki complete detail mil jayegi, jaise TikTok likes, followers aur views ke packages aur unki prices. Aap website ko visit bhi kar sakte hain: https://ah-vision-store.vercel.app/ — wahan se aap apni pasand ki service select kar ke order bhi kar sakte hain.',
    })

    // No voice note went out…
    expect(h.engineSendMedia).not.toHaveBeenCalled()
    // …and the link is in the single text reply — no follow-up.
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    const sent = h.engineSendText.mock.calls[0][0].text as string
    expect(sent).toContain(STORE_WEBSITE_URL)
    expect(sent).not.toContain(
      'maine aapko neeche website ki link bhi share kar di hai',
    )
  })

  it('an English explanatory reply that mentions the website goes out as TEXT — no voice note, no follow-up', async () => {
    await dispatchVoiceReply({
      transcript: 'I want to see your website please',
      replyText:
        'Sure — you can visit our website to see all of our services in detail, including TikTok likes, followers and views packages with their prices, and you can place your order right there: https://ah-vision-store.vercel.app/ — everything you need is listed on the site.',
    })

    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    const sent = h.engineSendText.mock.calls[0][0].text as string
    expect(sent).toContain(STORE_WEBSITE_URL)
    expect(sent).not.toContain("I've also shared our website link below")
  })

  it('a voice-note inbound with an explanatory reply that does not mention the website → TEXT, nothing extra', async () => {
    await dispatchVoiceReply({
      transcript: 'TikTok likes ki price kya hai',
      replyText:
        'TikTok 1000 Likes Rs 150 ke hain, aur order karne ke liye aapko bas apna TikTok link bhejna hota hai. Payment JazzCash se karne ke baad hum aapka order 24 ghante ke andar complete kar dete hain aur aapko screenshot bhi bhej dete hain.',
    })

    expect(h.engineSendMedia).not.toHaveBeenCalled()
    // Exactly one text send: the reply itself.
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('sends nothing extra when the reply goes out as text (the link is already in the message)', async () => {
    h.generateReply.mockResolvedValue({
      text: 'Ji, website ye rahi: https://ah-vision-store.vercel.app/ — detail wahan dekh lein.',
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)

    expect(h.engineSendMedia).not.toHaveBeenCalled()
    // Exactly one text send: the reply itself — no follow-up.
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    const sent = h.engineSendText.mock.calls[0][0].text as string
    expect(sent).toContain(STORE_WEBSITE_URL)
    expect(sent).not.toContain('maine aapko neeche website ki link bhi share kar di hai')
  })

  it('a failed link follow-up is a non-issue — the reply itself is text and is attempted exactly once', async () => {
    // TEXT-ONLY policy: there is no voice reply to protect and no
    // follow-up to fail — the reply goes out as text, and the
    // dispatcher attempts that single text send exactly once.
    h.engineSendText.mockRejectedValueOnce(new Error('meta down'))
    await dispatchVoiceReply({
      transcript: 'mujhe website dekhni hai',
      replyText:
        'Ji, hamari website par aapko hamari saari services ki complete detail mil jayegi, jaise TikTok likes, followers aur views ke packages aur unki prices. Aap website ko visit bhi kar sakte hain: https://ah-vision-store.vercel.app/ — wahan se aap apni pasand ki service select kar ke order bhi kar sakte hain.',
    })

    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })
})

describe('website-link helpers (Part 6)', () => {
  it('replyMentionsWebsite matches the bare URL and sub-paths, nothing else', () => {
    expect(
      replyMentionsWebsite('see https://ah-vision-store.vercel.app/ for details'),
    ).toBe(true)
    expect(
      replyMentionsWebsite(
        'see https://ah-vision-store.vercel.app/pricing.html for details',
      ),
    ).toBe(true)
    expect(replyMentionsWebsite('TikTok 1000 Likes Rs 150 ke hain.')).toBe(false)
    expect(replyMentionsWebsite('see https://example.com/ for details')).toBe(false)
  })

  it('websiteLinkFollowUpText renders the line + URL in each language', () => {
    expect(websiteLinkFollowUpText('hinglish')).toContain(
      'maine aapko neeche website ki link bhi share kar di hai',
    )
    expect(websiteLinkFollowUpText('hinglish')).toContain(STORE_WEBSITE_URL)
    expect(websiteLinkFollowUpText('urdu')).toContain('ویب سائٹ کا لنک')
    expect(websiteLinkFollowUpText('urdu')).toContain(STORE_WEBSITE_URL)
    expect(websiteLinkFollowUpText('english')).toContain(
      "I've also shared our website link below",
    )
    expect(websiteLinkFollowUpText('english')).toContain(STORE_WEBSITE_URL)
  })
})
