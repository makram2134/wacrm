import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiConfig } from '@/lib/ai/types'

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  latestInboundMessage: vi.fn(),
  transcribeVoiceNote: vi.fn(),
  logAiUsage: vi.fn(),
  generateCalls: [] as { messages: { role: string; content: string }[]; systemPrompt: string }[],
  contextMessages: [{ role: 'user', content: 'Hello, I need help with my order' }] as {
    role: string
    content: string
  }[],
  latestInbound: {
    content_type: 'text',
    content_text: 'Hello, I need help with my order',
    media_url: null,
    media_type: null,
  } as {
    content_type: string
    content_text: string | null
    media_url: string | null
    media_type: string | null
  },
  config: null as AiConfig | null,
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'agent',
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { id: 'conv-1' }, error: null }),
          }),
        }),
      }),
    },
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 500,
  }),
}))

vi.mock('@/lib/i18n/translate', () => ({
  getT: () => (key: string) => key,
}))

vi.mock('@/lib/ai/config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('@/lib/ai/context', () => ({
  buildConversationContext: h.buildConversationContext,
}))
vi.mock('@/lib/ai/knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('@/lib/ai/generate', () => ({ generateReply: h.generateReply }))
vi.mock('@/lib/ai/query', () => ({
  latestInboundMessage: h.latestInboundMessage,
  latestUserMessage: (messages: { role: string; content: string }[]) => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return messages[i].content
    }
    return messages.length > 0 ? messages[messages.length - 1].content : ''
  },
}))
vi.mock('@/lib/ai/transcribe', () => ({
  transcribeVoiceNote: h.transcribeVoiceNote,
}))
vi.mock('@/lib/ai/usage', () => ({ logAiUsage: h.logAiUsage }))
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => ({}) }))

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function geminiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai_compatible',
    model: 'gemini-2.0-flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    apiKey: 'test-key',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 10,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

function audioInbound() {
  return {
    content_type: 'audio',
    content_text: null,
    media_url: 'https://storage.example/voice-note.ogg',
    media_type: 'audio/ogg',
  }
}

function post() {
  return POST(
    new Request('http://t/api/ai/draft', {
      method: 'POST',
      body: JSON.stringify({ conversation_id: 'conv-1' }),
    }),
  ) as unknown as Promise<{ status: number; body: Record<string, unknown> }>
}

beforeEach(() => {
  __resetRateLimitForTests()
  vi.clearAllMocks()
  h.generateCalls = []
  h.contextMessages = [
    { role: 'user', content: 'Hello, I need help with my order' },
  ]
  h.latestInbound = {
    content_type: 'text',
    content_text: 'Hello, I need help with my order',
    media_url: null,
    media_type: null,
  }
  h.config = geminiConfig()
  h.loadAiConfig.mockImplementation(async () => h.config)
  h.buildConversationContext.mockImplementation(async () => h.contextMessages)
  h.retrieveKnowledge.mockResolvedValue([])
  h.generateReply.mockImplementation(async (args: {
    messages: { role: string; content: string }[]
    systemPrompt: string
  }) => {
    h.generateCalls.push({ messages: args.messages, systemPrompt: args.systemPrompt })
    return { text: 'Sure, happy to help!', usage: null }
  })
  h.latestInboundMessage.mockImplementation(async () => h.latestInbound)
  h.transcribeVoiceNote.mockResolvedValue('I need help with my order please')
  h.logAiUsage.mockResolvedValue(undefined)
})

describe('POST /api/ai/draft — voice notes', () => {
  it('transcribes the latest audio message and drafts from the transcript', async () => {
    h.latestInbound = audioInbound()

    const res = await post()

    expect(res.status).toBe(200)
    expect(res.body.draft).toBe('Sure, happy to help!')
    expect(res.body.voice_note).toBe('transcribed')
    expect(h.transcribeVoiceNote).toHaveBeenCalledWith({
      apiKey: 'test-key',
      model: 'gemini-2.0-flash',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      audioUrl: 'https://storage.example/voice-note.ogg',
      mimeType: 'audio/ogg',
    })
    expect(h.generateCalls).toHaveLength(1)
    const last = h.generateCalls[0].messages.at(-1)
    expect(last).toEqual({
      role: 'user',
      content: '[Voice message] I need help with my order please',
    })
    // A transcribed voice note is answered in English, like auto-reply.
    expect(h.generateCalls[0].systemPrompt).toContain('Reply in English')
  })

  it('still returns a draft when transcription fails, flagged unheard', async () => {
    h.latestInbound = audioInbound()
    h.transcribeVoiceNote.mockRejectedValueOnce(new Error('Gemini down'))

    const res = await post()

    expect(res.status).toBe(200)
    expect(res.body.draft).toBe('Sure, happy to help!')
    expect(res.body.voice_note).toBe('unheard')
    expect(h.generateCalls).toHaveLength(1)
    expect(h.generateCalls[0].messages).toEqual(h.contextMessages)
  })

  it('skips transcription for a non-Gemini provider and flags the voice note unheard', async () => {
    h.latestInbound = audioInbound()
    h.config = geminiConfig({ provider: 'openai', baseUrl: null })

    const res = await post()

    expect(res.status).toBe(200)
    expect(res.body.draft).toBe('Sure, happy to help!')
    expect(res.body.voice_note).toBe('unheard')
    expect(h.transcribeVoiceNote).not.toHaveBeenCalled()
    expect(h.generateCalls[0].messages).toEqual(h.contextMessages)
  })

  it('does not transcribe when the latest inbound is text', async () => {
    const res = await post()

    expect(res.status).toBe(200)
    expect(res.body.voice_note).toBeNull()
    expect(h.transcribeVoiceNote).not.toHaveBeenCalled()
  })

  it('drafts from a voice note alone, with no text messages in the thread', async () => {
    h.latestInbound = audioInbound()
    h.contextMessages = []

    const res = await post()

    expect(res.status).toBe(200)
    expect(res.body.voice_note).toBe('transcribed')
    expect(h.generateCalls[0].messages).toEqual([
      { role: 'user', content: '[Voice message] I need help with my order please' },
    ])
  })

  it('does not transcribe an audio message that already carries text', async () => {
    h.latestInbound = {
      ...audioInbound(),
      content_text: 'See my voice note',
    }

    const res = await post()

    expect(res.status).toBe(200)
    expect(res.body.voice_note).toBeNull()
    expect(h.transcribeVoiceNote).not.toHaveBeenCalled()
  })
})
