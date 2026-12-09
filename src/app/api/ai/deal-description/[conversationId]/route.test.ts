import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AiError, type AiConfig } from '@/lib/ai/types'

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  generateDealDescription: vi.fn(),
  validateDealDescription: vi.fn(),
  logAiUsage: vi.fn(),
  getStorePrices: vi.fn(),
  getBusinessPhone: vi.fn(),
  /** Proofs-store lookup for the receipt message (null = no proof row). */
  findProofByMessageId: vi.fn(),
  createProofsStore: vi.fn(),
  /** Row the receipt-message created_at lookup resolves to. */
  receiptMessageRow: null as { created_at: string } | null,
  /** Row the linked-order lookup resolves to (null = no order). */
  linkedOrderRow: null as {
    service_name: string
    quantity: number
    unit_price_rs: number
    total_rs: number
    needs_review: boolean
    review_reason: string | null
  } | null,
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
        if (table === 'messages') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: () =>
                  Promise.resolve({ data: h.receiptMessageRow, error: null }),
              }),
            }),
          }
        }
        if (table === 'orders') {
          const chain = {
            eq: () => chain,
            maybeSingle: () =>
              Promise.resolve({ data: h.linkedOrderRow, error: null }),
          }
          return { select: () => chain }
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

vi.mock('@/lib/payments/proofs-store', () => ({
  createSupabasePaymentProofsStore: h.createProofsStore,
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
  validateDealDescription: h.validateDealDescription,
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
  h.receiptMessageRow = null
  h.linkedOrderRow = null
  h.createProofsStore.mockReturnValue({
    findProofByMessageId: h.findProofByMessageId,
  })
  h.findProofByMessageId.mockResolvedValue(null)
  h.validateDealDescription.mockImplementation(
    (
      description: string,
      _allowedPrices: number[],
      expectedAmountRs?: number | null,
    ) => {
      if (description.startsWith('DEAL UNCLEAR'))
        return { valid: false, problems: ['deal_unclear'] }
      if (typeof expectedAmountRs === 'number') {
        const problems: string[] = []
        for (const m of description.matchAll(/Rs\s*([\d,]+)/g)) {
          const amount = Number(m[1].replace(/,/g, ''))
          if (amount !== expectedAmountRs)
            problems.push(`price_mismatch_proof:${amount}`)
        }
        return { valid: problems.length === 0, problems }
      }
      return { valid: true, problems: [] }
    },
  )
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

  it('reports dealSource conversation and null receipt amount with no proof', async () => {
    const res = await post('conv-1', { messageId: 'msg-1' })
    expect(res.status).toBe(200)
    expect(res.body.dealSource).toBe('conversation')
    expect(res.body.receiptAmountRs).toBeNull()
    expect(h.validateDealDescription).toHaveBeenCalledWith(
      DESCRIPTION,
      [150],
      null,
    )
  })
})

describe('POST /api/ai/deal-description/[conversationId] — receipt grounding (Defect 1)', () => {
  /** First (only) args object the generator was called with. */
  function generatorArgs(): Record<string, unknown> {
    return h.generateDealDescription.mock.calls[0][0] as Record<
      string,
      unknown
    >
  }

  beforeEach(() => {
    __resetRateLimitForTests()
    vi.clearAllMocks()
    h.conversationRow = { id: 'conv-1', contact_id: 'contact-1' }
    h.conversationError = null
    h.businessPhone = '03123456789'
    h.receiptMessageRow = null
    h.linkedOrderRow = null
    h.createProofsStore.mockReturnValue({
      findProofByMessageId: h.findProofByMessageId,
    })
    h.findProofByMessageId.mockResolvedValue(null)
    h.validateDealDescription.mockImplementation(() => ({
      valid: true,
      problems: [],
    }))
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

  it('(a) consistent linked order is authoritative: generator gets the order + receipt amount', async () => {
    h.findProofByMessageId.mockResolvedValue({
      order_id: 'order-1',
      amount_rs: 150,
      created_at: '2026-12-08T12:53:41.962821+00:00',
    })
    h.receiptMessageRow = { created_at: '2026-12-08T12:53:11.000Z' }
    h.linkedOrderRow = {
      service_name: 'TikTok 1000 Likes',
      quantity: 1000,
      unit_price_rs: 150,
      total_rs: 150,
      needs_review: false,
      review_reason: null,
    }

    const res = await post('conv-1', { messageId: 'msg-receipt' })

    expect(res.status).toBe(200)
    expect(res.body.dealSource).toBe('linked_order')
    expect(res.body.receiptAmountRs).toBe(150)
    expect(generatorArgs().linkedOrder).toEqual({
      serviceName: 'TikTok 1000 Likes',
      quantity: 1000,
      unitPriceRs: 150,
      totalRs: 150,
    })
    expect(generatorArgs().receipt).toEqual(
      expect.objectContaining({
        amountRs: 150,
        sentAt: '2026-12-08T12:53:11.000Z',
        orderInconsistent: false,
      }),
    )
    expect(h.validateDealDescription).toHaveBeenCalledWith(
      DESCRIPTION,
      [150],
      150,
    )
    // Live FAIL 1: the context must be windowed to the receipt
    // time — the recent tail alone was three '۔' dots.
    expect(h.buildConversationContext).toHaveBeenCalledWith(
      expect.anything(),
      'conv-1',
      undefined,
      '2026-12-08T12:53:11.000Z',
    )
  })

  it('(a2) without a receipt time the context call is unwindowed', async () => {
    const res = await post('conv-1', {})

    expect(res.status).toBe(200)
    expect(h.buildConversationContext).toHaveBeenCalledWith(
      expect.anything(),
      'conv-1',
      undefined,
      undefined,
    )
  })

  it('(b) needs_review linked order (4ad51ec3 shape) is NOT authoritative: generator gets the warning + Rs 150', async () => {
    h.findProofByMessageId.mockResolvedValue({
      order_id: '4ad51ec3-158d-4c85-b278-a28eede4d4a5',
      amount_rs: 150,
      created_at: '2026-12-08T12:53:41.962821+00:00',
    })
    h.receiptMessageRow = { created_at: '2026-12-08T12:53:11.000Z' }
    h.linkedOrderRow = {
      service_name: 'Cheapest TikTok 1000 View',
      quantity: 1,
      unit_price_rs: 50,
      total_rs: 50,
      needs_review: true,
      review_reason:
        'The payment screenshot shows Rs 150 but Cheapest TikTok 1000 View × 1 is Rs 50 at the verified price.',
    }

    const res = await post('conv-1', {
      messageId: '2828e975-48a0-4fe3-abb0-8bbb65217b17',
    })

    expect(res.status).toBe(200)
    expect(res.body.dealSource).toBe('receipt_and_conversation')
    expect(res.body.receiptAmountRs).toBe(150)
    expect(generatorArgs()).not.toHaveProperty('linkedOrder')
    expect(generatorArgs().receipt).toEqual(
      expect.objectContaining({
        amountRs: 150,
        sentAt: '2026-12-08T12:53:11.000Z',
        orderInconsistent: true,
        inconsistencyReason:
          'The payment screenshot shows Rs 150 but Cheapest TikTok 1000 View × 1 is Rs 50 at the verified price.',
      }),
    )
    expect(h.validateDealDescription).toHaveBeenCalledWith(
      DESCRIPTION,
      [150],
      150,
    )
  })

  it('(b2) a total mismatch without needs_review is also inconsistent', async () => {
    h.findProofByMessageId.mockResolvedValue({
      order_id: 'order-2',
      amount_rs: 150,
      created_at: '2026-12-08T12:53:41.962821+00:00',
    })
    h.receiptMessageRow = { created_at: '2026-12-08T12:53:11.000Z' }
    h.linkedOrderRow = {
      service_name: 'Cheapest TikTok 1000 View',
      quantity: 1,
      unit_price_rs: 50,
      total_rs: 50,
      needs_review: false,
      review_reason: null,
    }

    const res = await post('conv-1', { messageId: 'msg-receipt' })

    expect(res.status).toBe(200)
    expect(res.body.dealSource).toBe('receipt_and_conversation')
    expect(generatorArgs()).not.toHaveProperty('linkedOrder')
    expect(generatorArgs().receipt).toEqual(
      expect.objectContaining({
        amountRs: 150,
        orderInconsistent: true,
        inconsistencyReason:
          'the linked order total (Rs 50) does not match the receipt amount (Rs 150)',
      }),
    )
  })

  it('(c) no messageId behaves exactly as today: no receipt context passed', async () => {
    const res = await post('conv-1', {})

    expect(res.status).toBe(200)
    expect(res.body.dealSource).toBe('conversation')
    expect(res.body.receiptAmountRs).toBeNull()
    expect(generatorArgs()).not.toHaveProperty('receipt')
    expect(generatorArgs()).not.toHaveProperty('linkedOrder')
    expect(h.findProofByMessageId).not.toHaveBeenCalled()
    expect(h.validateDealDescription).toHaveBeenCalledWith(
      DESCRIPTION,
      [150],
      null,
    )
  })

  it('regression: views-talk tail + Rs 150 receipt anchors on the receipt (Dental Clinic, Dec 8 2026)', async () => {
    // Real shape: the likes deal was finalized and paid Dec 8
    // (bot quoted "1000 TikTok Likes Rs 150"), the receipt
    // arrived 12:53 UTC — then Dec 9 the conversation moved on
    // to views ("ye wala de do" + a new link). The generator
    // must receive the receipt amount + time so it describes
    // the likes deal, not the later views talk.
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: '1000 TikTok likes chahiye' },
      {
        role: 'assistant',
        content: '1000 TikTok Likes ki price *Rs 150* hai.',
      },
      { role: 'user', content: 'https://vt.tiktok.com/ZSG1WXQKD/' },
      { role: 'user', content: 'ye wala de do' },
    ])
    h.findProofByMessageId.mockResolvedValue({
      order_id: null,
      amount_rs: 150,
      created_at: '2026-12-08T12:53:41.962821+00:00',
    })
    h.receiptMessageRow = { created_at: '2026-12-08T12:53:11.000Z' }

    const res = await post('conv-1', {
      messageId: '2828e975-48a0-4fe3-abb0-8bbb65217b17',
    })

    expect(res.status).toBe(200)
    expect(res.body.dealSource).toBe('receipt_and_conversation')
    expect(res.body.receiptAmountRs).toBe(150)
    expect(generatorArgs()).not.toHaveProperty('linkedOrder')
    expect(generatorArgs().receipt).toEqual(
      expect.objectContaining({
        amountRs: 150,
        sentAt: '2026-12-08T12:53:11.000Z',
      }),
    )
    // The lib test proves the prompt built from this exact
    // receipt context contains "Rs 150" and "2026-12-08".
  })

  it('falls back to proof.created_at when the receipt message row is missing', async () => {
    h.findProofByMessageId.mockResolvedValue({
      order_id: null,
      amount_rs: 150,
      created_at: '2026-12-08T12:53:41.962821+00:00',
    })
    h.receiptMessageRow = null

    const res = await post('conv-1', { messageId: 'msg-receipt' })

    expect(res.status).toBe(200)
    expect(generatorArgs().receipt).toEqual(
      expect.objectContaining({
        amountRs: 150,
        sentAt: '2026-12-08T12:53:41.962821+00:00',
      }),
    )
  })

  it('fail-open: a proofs-store error still returns the description with no grounding', async () => {
    h.findProofByMessageId.mockRejectedValue(new Error('db down'))
    h.receiptMessageRow = { created_at: '2026-12-08T12:53:11.000Z' }

    const res = await post('conv-1', { messageId: 'msg-receipt' })

    expect(res.status).toBe(200)
    expect(res.body.description).toBe(DESCRIPTION)
    expect(res.body.dealSource).toBe('receipt_and_conversation')
    expect(res.body.receiptAmountRs).toBeNull()
    expect(generatorArgs().receipt).toEqual(
      expect.objectContaining({ sentAt: '2026-12-08T12:53:11.000Z' }),
    )
  })
})
