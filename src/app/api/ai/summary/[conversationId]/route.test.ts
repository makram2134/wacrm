import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AiError, type AiConfig } from '@/lib/ai/types'

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  summarizeConversation: vi.fn(),
  logAiUsage: vi.fn(),
  /** Row the conversation lookup resolves to (null = not found). */
  conversationRow: { id: 'conv-1' } as { id: string } | null,
  /** Error the conversation lookup resolves with. */
  conversationError: null as { message: string } | null,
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
            maybeSingle: () =>
              Promise.resolve({
                data: h.conversationRow,
                error: h.conversationError,
              }),
          }),
        }),
      }),
    },
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 403,
  }),
  UnauthorizedError: class UnauthorizedError extends Error {},
}))

vi.mock('@/lib/ai/config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('@/lib/ai/context', () => ({
  buildConversationContext: h.buildConversationContext,
}))
vi.mock('@/lib/ai/summary', () => ({
  summarizeConversation: h.summarizeConversation,
}))
vi.mock('@/lib/ai/usage', () => ({ logAiUsage: h.logAiUsage }))
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => ({}) }))

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

type Res = { status: number; body: Record<string, unknown> }

function post(conversationId: string) {
  return POST(
    new Request(`http://t/api/ai/summary/${conversationId}`, {
      method: 'POST',
    }),
    { params: Promise.resolve({ conversationId }) },
  ) as unknown as Promise<Res>
}

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai_compatible',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://example.test/v1beta/openai/',
    apiKey: 'key',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

const MESSAGES = [
  { role: 'user', content: 'TikTok 500 likes chahiye' },
  { role: 'assistant', content: '500 likes Rs 75 ke hain.' },
  { role: 'user', content: 'Theek hai, order karo' },
]

beforeEach(() => {
  __resetRateLimitForTests()
  vi.clearAllMocks()
  h.conversationRow = { id: 'conv-1' }
  h.conversationError = null
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue(MESSAGES)
  h.summarizeConversation.mockResolvedValue({
    summary:
      'The customer wants 500 TikTok likes and has placed the order, but has not sent payment yet. Ask them to send the payment so you can start the order.',
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  })
})

describe('POST /api/ai/summary/[conversationId]', () => {
  it('returns the one-paragraph summary for a conversation with messages', async () => {
    const res = await post('conv-1')
    expect(res.status).toBe(200)
    expect(typeof res.body.summary).toBe('string')
    expect(res.body.summary as string).toContain('500 TikTok likes')
    expect(h.summarizeConversation).toHaveBeenCalledWith({
      config: expect.objectContaining({ model: 'gemini-3.5-flash-lite' }),
      messages: MESSAGES,
      // Pool fallback (Feature 2, batch 8): the route passes its
      // client + account so the summary can retry on the next key.
      db: expect.anything(),
      accountId: 'acc-1',
    })
  })

  it('returns 404 when the conversation is not in the caller account', async () => {
    h.conversationRow = null
    const res = await post('conv-1')
    expect(res.status).toBe(404)
    expect(h.summarizeConversation).not.toHaveBeenCalled()
  })

  it('returns 400 ai_not_configured when no AI config exists', async () => {
    h.loadAiConfig.mockResolvedValue(null)
    const res = await post('conv-1')
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('ai_not_configured')
    expect(h.summarizeConversation).not.toHaveBeenCalled()
  })

  it('returns 400 no_messages for an empty conversation', async () => {
    h.buildConversationContext.mockResolvedValue([])
    const res = await post('conv-1')
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('no_messages')
    expect(h.summarizeConversation).not.toHaveBeenCalled()
  })

  it('passes a provider failure through with its status and code', async () => {
    h.summarizeConversation.mockRejectedValue(
      new AiError('The AI provider took too long to respond.', {
        code: 'timeout',
        status: 504,
      }),
    )
    const res = await post('conv-1')
    expect(res.status).toBe(504)
    expect(res.body.code).toBe('timeout')
  })

  it('returns 502 when the model returns an empty summary', async () => {
    // The lib trims, so a whitespace-only model output arrives as ''.
    h.summarizeConversation.mockResolvedValue({ summary: '', usage: null })
    const res = await post('conv-1')
    expect(res.status).toBe(502)
    expect(res.body.code).toBe('summary_empty')
  })
})
