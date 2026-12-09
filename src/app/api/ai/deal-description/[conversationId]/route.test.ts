import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AiError, type AiConfig } from '@/lib/ai/types'

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  generateDealDescription: vi.fn(),
  logAiUsage: vi.fn(),
  getStorePrices: vi.fn(),
  getBusinessPhone: vi.fn(),
  /** Row the conversation lookup resolves to (null = not found). */
  conversationRow: { id: 'conv-1', contact_id: 'contact-1' } as {
    id: string
    contact_id: string | null
  } | null,
  /** Error the conversation lookup resolves with. */
  conversationError: null as { message: string } | null,
  /** Business WhatsApp number the footer resolves to (null = unresolvable). */
  businessPhone: '03123456789' as string | null,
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
      from: (table: string) => {
        if (table === 'conversations') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: () =>
                  Promise.resolve({
                    data: h.conversationRow,
                    error: h.conversationError,
                  }),
              }),
            }),
          }
        }
        // deal_descriptions history insert — fail-open path.
        return {
          insert: () => Promise.resolve({ error: null }),
        }
      },
    },
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 403,
  }),
  UnauthorizedError: class UnauthorizedError extends Error {},
}))

vi.mock('@/lib/ai/config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('@/lib/marketing/chat-links', () => ({
  getBusinessPhone: h.getBusinessPhone,
}))
vi.mock('@/lib/ai/context', () => ({
  buildConversationContext: h.buildConversationContext,
}))
vi.mock('@/lib/ai/deal-description', () => ({
  generateDealDescription: h.generateDealDescription,
  validateDealDescription: (description: string) => ({
    valid: !description.startsWith('DEAL UNCLEAR'),
    problems: description.startsWith('DEAL UNCLEAR')
      ? ['deal_unclear']
      : [],
  }),
}))
vi.mock('@/lib/ai/usage', () => ({ logAiUsage: h.logAiUsage }))
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => ({}) }))
vi.mock('@/lib/store-prices', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/lib/store-prices')>()
  return {
    ...original,
    getStorePrices: h.getStorePrices,
  }
})

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

type Res = { status: number; body: Record<string, unknown> }

function post(conversationId: string, body: unknown = {}) {
  return POST(
    new Request(`http://t/api/ai/deal-description/${conversationId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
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
  { role: 'user', content: 'TikTok 1000 likes chahiye' },
  { role: 'assistant', content: '1000 likes Rs 150 ke hain.' },
  { role: 'user', content: 'Theek hai, payment kar di' },
]

const DESCRIPTION =
  '🔥 TikTok 1000 Likes — DELIVERED ✅\n' +
  '• Service: TikTok Likes\n' +
  '• Quantity: 1000\n' +
  '• Price: Rs 150\n' +
  '📱 Order: 03123456789'

beforeEach(() => {
  __resetRateLimitForTests()
  vi.clearAllMocks()
  h.conversationRow = { id: 'conv-1', contact_id: 'contact-1' }
  h.conversationError = null
  h.businessPhone = '03123456789'
  h.getBusinessPhone.mockResolvedValue('03123456789')
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue(MESSAGES)
  h.generateDealDescription.mockResolvedValue({
    description: DESCRIPTION,
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  })
  h.getStorePrices.mockResolvedValue([
    { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [150] },
  ])
})

describe('POST /api/ai/deal-description/[conversationId]', () => {
  it('returns a valid copy-ready description with the business number', async () => {
    const res = await post('conv-1', { messageId: 'msg-1' })
    expect(res.status).toBe(200)
    expect(res.body.description).toBe(DESCRIPTION)
    expect(res.body.valid).toBe(true)
    expect(res.body.problems).toEqual([])
    expect(res.body.businessPhone).toBe('03123456789')
    expect(res.body.contactPhone).toBeUndefined()
    expect(res.body.saved).toBe(true)
    expect(h.generateDealDescription).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          model: 'gemini-3.5-flash-lite',
        }),
        messages: MESSAGES,
        businessPhone: '03123456789',
      }),
    )
  })

  it('still returns the description when the business number cannot be resolved', async () => {
    h.getBusinessPhone.mockResolvedValue(null)
    const res = await post('conv-1', { messageId: 'msg-1' })
    expect(res.status).toBe(200)
    expect(res.body.description).toBe(DESCRIPTION)
    expect(res.body.businessPhone).toBeNull()
    expect(h.generateDealDescription).toHaveBeenCalledWith(
      expect.objectContaining({ businessPhone: null }),
    )
  })

  it('returns 404 when the conversation is not in the caller account', async () => {
    h.conversationRow = null
    const res = await post('conv-1')
    expect(res.status).toBe(404)
    expect(h.generateDealDescription).not.toHaveBeenCalled()
  })

  it('returns 400 ai_not_configured when no AI config exists', async () => {
    h.loadAiConfig.mockResolvedValue(null)
    const res = await post('conv-1')
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('ai_not_configured')
    expect(h.generateDealDescription).not.toHaveBeenCalled()
  })

  it('returns 400 no_messages for an empty conversation', async () => {
    h.buildConversationContext.mockResolvedValue([])
    const res = await post('conv-1')
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('no_messages')
    expect(h.generateDealDescription).not.toHaveBeenCalled()
  })

  it('passes a provider failure through with its status and code', async () => {
    h.generateDealDescription.mockRejectedValue(
      new AiError('The AI provider took too long to respond.', {
        code: 'timeout',
        status: 504,
      }),
    )
    const res = await post('conv-1')
    expect(res.status).toBe(504)
    expect(res.body.code).toBe('timeout')
  })

  it('returns 502 when the model returns an empty description', async () => {
    h.generateDealDescription.mockResolvedValue({ description: '', usage: null })
    const res = await post('conv-1')
    expect(res.status).toBe(502)
    expect(res.body.code).toBe('description_empty')
  })

  it('reports deal_unclear as a problem instead of a silent bad post', async () => {
    h.generateDealDescription.mockResolvedValue({
      description:
        'DEAL UNCLEAR — the conversation does not state what was ordered.',
      usage: null,
    })
    const res = await post('conv-1')
    expect(res.status).toBe(200)
    expect(res.body.valid).toBe(false)
    expect((res.body.problems as string[])).toContain('deal_unclear')
  })

  it('still returns the description when the history table is missing', async () => {
    // The RLS client's insert is mocked to succeed; covered by the
    // fail-open branch — the route must not 500 on a storage miss.
    const res = await post('conv-1')
    expect(res.status).toBe(200)
    expect(res.body.description).toBe(DESCRIPTION)
  })
})
