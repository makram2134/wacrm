import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AiError, type AiConfig } from '@/lib/ai/types'

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  analyzeFromBytes: vi.fn(),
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
    supabase: {},
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 403,
  }),
  UnauthorizedError: class UnauthorizedError extends Error {},
}))

vi.mock('@/lib/ai/config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('@/lib/payments/vision', () => ({
  canUseGeminiVision: (config: AiConfig | null) =>
    config !== null &&
    config.provider === 'openai_compatible' &&
    (config.baseUrl ?? '').includes('generativelanguage.googleapis.com'),
  analyzePaymentScreenshotFromBytes: h.analyzeFromBytes,
  MAX_PAYMENT_IMAGE_BYTES: 20 * 1024 * 1024,
}))

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

type Res = { status: number; body: Record<string, unknown> }

function post(body: unknown) {
  return POST(
    new Request('http://t/api/payments/blur-verify', {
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

const IMAGE = Buffer.from('fake-image-bytes').toString('base64')

beforeEach(() => {
  __resetRateLimitForTests()
  vi.clearAllMocks()
  h.loadAiConfig.mockResolvedValue(geminiConfig())
  h.analyzeFromBytes.mockResolvedValue({
    amount_rs: null,
    sender_number: null,
    sender_name: null,
    is_payment_screenshot: false,
  })
})

describe('POST /api/payments/blur-verify', () => {
  it('verifies the blur when no number is readable any more', async () => {
    const res = await post({ imageBase64: IMAGE, mimeType: 'image/jpeg' })
    expect(res.status).toBe(200)
    expect(res.body.verified).toBe(true)
    expect(res.body.numbersFound).toEqual([])
  })

  it('fails verification when a number is still readable', async () => {
    h.analyzeFromBytes.mockResolvedValue({
      amount_rs: 150,
      sender_number: '03123456789',
      sender_name: 'Test',
      is_payment_screenshot: true,
    })
    const res = await post({ imageBase64: IMAGE, mimeType: 'image/jpeg' })
    expect(res.status).toBe(200)
    expect(res.body.verified).toBe(false)
    expect(res.body.numbersFound).toEqual(['03123456789'])
  })

  it('reports a failed re-read as not verified, never as a pass', async () => {
    h.analyzeFromBytes.mockRejectedValue(
      new AiError('Gemini returned an empty vision result.', {
        code: 'empty_vision',
        status: 502,
      }),
    )
    const res = await post({ imageBase64: IMAGE, mimeType: 'image/jpeg' })
    expect(res.status).toBe(502)
    expect(res.body.verified).toBe(false)
    expect(res.body.code).toBe('verify_failed')
  })

  it('returns 400 when no image is supplied', async () => {
    const res = await post({ imageBase64: '' })
    expect(res.status).toBe(400)
    expect(h.analyzeFromBytes).not.toHaveBeenCalled()
  })

  it('returns 400 vision_unavailable for a non-Gemini account', async () => {
    h.loadAiConfig.mockResolvedValue({
      ...geminiConfig(),
      provider: 'openai',
      baseUrl: null,
    })
    const res = await post({ imageBase64: IMAGE })
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('vision_unavailable')
    expect(h.analyzeFromBytes).not.toHaveBeenCalled()
  })
})
