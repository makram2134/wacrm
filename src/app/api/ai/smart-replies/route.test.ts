import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FALLBACK_PRICES } from '@/lib/store-prices'

const h = vi.hoisted(() => ({
  conversation: { id: 'conv-1' } as { id: string } | null,
  convError: null as unknown,
  config: null as unknown,
  messages: [] as { role: 'user' | 'assistant'; content: string }[],
  generatedText: '1. Ji, TikTok 1000 Likes Rs 150 ke hain.\n2. Aap kitne chahiye?\n3. Order confirm kar dein.',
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
    role: 'admin',
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: h.conversation, error: h.convError }),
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

vi.mock('@/lib/ai/config', () => ({
  loadAiConfig: async () => h.config,
}))

vi.mock('@/lib/ai/context', () => ({
  buildConversationContext: async () => h.messages,
}))

vi.mock('@/lib/ai/generate', () => ({
  generateReply: async () => ({ text: h.generatedText, handoff: false, usage: null }),
}))

vi.mock('@/lib/ai/usage', () => ({
  logAiUsage: async () => {},
}))

vi.mock('@/lib/ai/admin-client', () => ({
  supabaseAdmin: () => ({}),
}))

vi.mock('@/lib/store-prices', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/store-prices')>()
  return {
    ...original,
    getStorePrices: async () => FALLBACK_PRICES,
  }
})

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function post(body: unknown) {
  return {
    json: async () => body,
  } as unknown as Request
}

describe('POST /api/ai/smart-replies', () => {
  beforeEach(() => {
    __resetRateLimitForTests()
    h.conversation = { id: 'conv-1' }
    h.convError = null
    h.config = {
      provider: 'openai',
      model: 'gpt-test',
      apiKey: 'k',
      baseUrl: null,
      systemPrompt: null,
      isActive: true,
      autoReplyEnabled: false,
      autoReplyMaxPerConversation: 0,
      handoffAgentId: null,
      embeddingsApiKey: null,
    }
    h.messages = [{ role: 'user', content: 'TikTok 1000 Likes kitne ka hai?' }]
    h.generatedText =
      '1. Ji, TikTok 1000 Likes Rs 150 ke hain.\n2. Aap kitne chahiye?\n3. Order confirm kar dein.'
  })

  it('returns exactly 3 parsed suggestions and never sends anything', async () => {
    const res = await POST(post({ conversation_id: 'conv-1' }))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      suggestions: [
        'Ji, TikTok 1000 Likes Rs 150 ke hain.',
        'Aap kitne chahiye?',
        'Order confirm kar dein.',
      ],
    })
  })

  it('returns fewer suggestions when the model gives fewer — never pads', async () => {
    h.generatedText = '1. Only one suggestion.'
    const res = await POST(post({ conversation_id: 'conv-1' }))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ suggestions: ['Only one suggestion.'] })
  })

  it('400s when conversation_id is missing, 404s when not found', async () => {
    const missing = await POST(post({}))
    expect(missing.status).toBe(400)
    h.conversation = null
    const notFound = await POST(post({ conversation_id: 'conv-1' }))
    expect(notFound.status).toBe(404)
  })

  it('400s when AI is not configured or there are no messages', async () => {
    h.config = null
    const noConfig = await POST(post({ conversation_id: 'conv-1' }))
    expect(noConfig.status).toBe(400)
    h.config = {
      provider: 'openai',
      model: 'gpt-test',
      apiKey: 'k',
      baseUrl: null,
      systemPrompt: null,
      isActive: true,
      autoReplyEnabled: false,
      autoReplyMaxPerConversation: 0,
      handoffAgentId: null,
      embeddingsApiKey: null,
    }
    h.messages = []
    const noMessages = await POST(post({ conversation_id: 'conv-1' }))
    expect(noMessages.status).toBe(400)
  })
})
