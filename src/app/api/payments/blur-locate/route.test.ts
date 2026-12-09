import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AiError, type AiConfig } from '@/lib/ai/types'

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  locatePhoneNumbers: vi.fn(),
  locatePersonNames: vi.fn(),
  getBusinessName: vi.fn(),
  findProofByMessageId: vi.fn(),
  /** Row the message lookup resolves to (null = not found). */
  messageRow: {
    id: 'msg-1',
    content_type: 'image',
    media_url: 'https://example.test/shot.jpg',
    media_type: 'image/jpeg',
  } as {
    id: string
    content_type: string
    media_url: string | null
    media_type: string | null
  } | null,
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
              Promise.resolve({ data: h.messageRow, error: null }),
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
vi.mock('@/lib/payments/number-locate', () => ({
  canUseNumberLocate: (config: AiConfig | null) =>
    config !== null &&
    config.provider === 'openai_compatible' &&
    (config.baseUrl ?? '').includes('generativelanguage.googleapis.com'),
  locatePhoneNumbers: h.locatePhoneNumbers,
}))
vi.mock('@/lib/payments/name-locate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/name-locate')>()),
  locatePersonNames: h.locatePersonNames,
}))
vi.mock('@/lib/marketing/chat-links', () => ({
  getBusinessName: h.getBusinessName,
}))
vi.mock('@/lib/payments/proofs-store', () => ({
  createSupabasePaymentProofsStore: () => ({
    findProofByMessageId: h.findProofByMessageId,
  }),
}))

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

type Res = { status: number; body: Record<string, unknown> }

function post(body: unknown) {
  return POST(
    new Request('http://t/api/payments/blur-locate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>
}

function geminiConfig(): AiConfig {
  return {
    provider: 'openai_compatible',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    apiKey: 'key',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
  }
}

beforeEach(() => {
  __resetRateLimitForTests()
  vi.clearAllMocks()
  h.messageRow = {
    id: 'msg-1',
    content_type: 'image',
    media_url: 'https://example.test/shot.jpg',
    media_type: 'image/jpeg',
  }
  h.loadAiConfig.mockResolvedValue(geminiConfig())
  h.findProofByMessageId.mockResolvedValue({
    sender_number: '03123456789',
    sender_name: 'NAIMAT ULLAH',
  })
  h.getBusinessName.mockResolvedValue('AH Vision')
  h.locatePersonNames.mockResolvedValue({ names: [], noneFound: true })
  h.locatePhoneNumbers.mockResolvedValue({
    numbers: [
      {
        digits: '03123456789',
        box: { x_min: 100, y_min: 200, x_max: 400, y_max: 260 },
        confidence: 0.9,
      },
    ],
    noneFound: false,
  })
})

describe('POST /api/payments/blur-locate', () => {
  it('returns boxes, numbers and min confidence for an image message', async () => {
    const res = await post({ messageId: 'msg-1' })
    expect(res.status).toBe(200)
    expect(res.body.boxes).toEqual([
      { x_min: 100, y_min: 200, x_max: 400, y_max: 260 },
    ])
    expect(res.body.numbers).toEqual(['03123456789'])
    expect(res.body.names).toEqual([])
    expect(res.body.minConfidence).toBe(0.9)
    expect(res.body.noneFound).toBe(false)
    // The known sender number is handed to the locator as a hint.
    expect(h.locatePhoneNumbers).toHaveBeenCalledWith(
      expect.objectContaining({ expectedNumber: '03123456789' }),
    )
    // The known sender name is handed to the name locator as a hint.
    expect(h.locatePersonNames).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedSenderName: 'NAIMAT ULLAH',
        businessName: 'AH Vision',
      }),
    )
  })

  it('merges sender-name boxes into the blur boxes and keeps the recipient visible', async () => {
    h.locatePersonNames.mockResolvedValue({
      names: [
        {
          name: 'NAIMAT ULLAH',
          box: { x_min: 100, y_min: 400, x_max: 400, y_max: 460 },
          confidence: 0.85,
          role: 'sender',
        },
        {
          name: 'ALI HASNAIN',
          box: { x_min: 100, y_min: 300, x_max: 400, y_max: 360 },
          confidence: 0.8,
          role: 'recipient',
        },
        {
          name: 'AH Vision',
          box: { x_min: 500, y_min: 300, x_max: 700, y_max: 360 },
          confidence: 0.8,
          role: 'sender',
        },
      ],
      noneFound: false,
    })
    const res = await post({ messageId: 'msg-1' })
    expect(res.status).toBe(200)
    // Number box + sender-name box; the recipient and the business
    // name are left out so the payment proof stays visible.
    expect(res.body.boxes).toEqual([
      { x_min: 100, y_min: 200, x_max: 400, y_max: 260 },
      { x_min: 100, y_min: 400, x_max: 400, y_max: 460 },
    ])
    expect(res.body.names).toEqual(['NAIMAT ULLAH'])
    expect(res.body.minConfidence).toBe(0.85)
    expect(res.body.noneFound).toBe(false)
  })

  it('still returns the numbers when the name locate fails', async () => {
    h.locatePersonNames.mockRejectedValue(new Error('Gemini down'))
    const res = await post({ messageId: 'msg-1' })
    expect(res.status).toBe(200)
    expect(res.body.numbers).toEqual(['03123456789'])
    expect(res.body.names).toEqual([])
    expect(res.body.noneFound).toBe(false)
  })

  it('reports noneFound only when neither a number nor a name is found', async () => {
    h.locatePhoneNumbers.mockResolvedValue({ numbers: [], noneFound: true })
    h.locatePersonNames.mockResolvedValue({
      names: [
        {
          name: 'NAIMAT ULLAH',
          box: { x_min: 100, y_min: 400, x_max: 400, y_max: 460 },
          confidence: 0.85,
          role: 'sender',
        },
      ],
      noneFound: false,
    })
    const res = await post({ messageId: 'msg-1' })
    expect(res.status).toBe(200)
    expect(res.body.noneFound).toBe(false)
    expect(res.body.names).toEqual(['NAIMAT ULLAH'])
  })

  it('reports noneFound when the model sees no number', async () => {
    h.locatePhoneNumbers.mockResolvedValue({ numbers: [], noneFound: true })
    const res = await post({ messageId: 'msg-1' })
    expect(res.status).toBe(200)
    expect(res.body.noneFound).toBe(true)
    expect(res.body.boxes).toEqual([])
  })

  it('returns 404 for an unknown message', async () => {
    h.messageRow = null
    const res = await post({ messageId: 'msg-1' })
    expect(res.status).toBe(404)
    expect(h.locatePhoneNumbers).not.toHaveBeenCalled()
  })

  it('returns 400 for a non-image message', async () => {
    h.messageRow = {
      id: 'msg-1',
      content_type: 'text',
      media_url: null,
      media_type: null,
    }
    const res = await post({ messageId: 'msg-1' })
    expect(res.status).toBe(400)
    expect(h.locatePhoneNumbers).not.toHaveBeenCalled()
  })

  it('returns 400 vision_unavailable for a non-Gemini account', async () => {
    h.loadAiConfig.mockResolvedValue({
      ...geminiConfig(),
      provider: 'openai',
      baseUrl: null,
    })
    const res = await post({ messageId: 'msg-1' })
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('vision_unavailable')
    expect(h.locatePhoneNumbers).not.toHaveBeenCalled()
  })

  it('passes a locate failure through with its status and code', async () => {
    h.locatePhoneNumbers.mockRejectedValue(
      new AiError('Gemini returned an empty locate result.', {
        code: 'empty_locate',
        status: 502,
      }),
    )
    const res = await post({ messageId: 'msg-1' })
    expect(res.status).toBe(502)
    expect(res.body.code).toBe('empty_locate')
  })
})
