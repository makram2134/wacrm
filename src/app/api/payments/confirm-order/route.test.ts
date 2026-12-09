import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiConfig } from '@/lib/ai/types'

const h = vi.hoisted(() => ({
  proofRow: null as Record<string, unknown> | null,
  messages: [] as { role: string; content: string }[],
  aiConfig: null as AiConfig | null,
  aiDeal: null as unknown,
  aiUsage: null as unknown,
  serviceResult: null as Record<string, unknown> | null,
  mirrorCalls: [] as unknown[],
  emitCalls: [] as unknown[],
  logCalls: [] as unknown[],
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
        if (table === 'payment_proofs') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: h.proofRow, error: null }),
              }),
            }),
          }
        }
        throw new Error(`unexpected table ${table}`)
      },
    },
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 403,
  }),
  UnauthorizedError: class UnauthorizedError extends Error {},
}))

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: (r: unknown) => ({ body: { error: 'rate_limited' }, status: 429, rateLimit: r }),
  RATE_LIMITS: { aiDraft: { limit: 20, windowMs: 60_000 }, aiDraftAccount: { limit: 60, windowMs: 60_000 } },
}))

vi.mock('@/lib/ai/config', () => ({
  loadAiConfig: async () => h.aiConfig,
}))
vi.mock('@/lib/ai/context', () => ({
  buildConversationContext: async () => h.messages,
}))
vi.mock('@/lib/ai/payment-order-extraction', () => ({
  extractPaymentOrderWithAi: async () => ({
    deal: h.aiDeal,
    unclearReason: null,
    usage: h.aiUsage,
  }),
}))
vi.mock('@/lib/ai/usage', () => ({
  logAiUsage: async (...args: unknown[]) => {
    h.logCalls.push(args)
  },
}))
vi.mock('@/lib/ai/admin-client', () => ({
  supabaseAdmin: () => ({}),
}))
vi.mock('@/lib/store-prices', () => ({
  FALLBACK_PRICES: [],
  getStorePrices: async () => [],
}))
vi.mock('@/lib/orders/create-from-payment', () => ({
  createOrderFromOwnerConfirmedPayment: async () => h.serviceResult,
  createSupabasePaymentOrderStore: () => ({ __store: true }),
}))
vi.mock('@/lib/orders/deal-mirror', () => ({
  createSupabaseDealMirrorStore: () => ({}),
  mirrorOrderToDeal: async (...args: unknown[]) => {
    h.mirrorCalls.push(args)
  },
}))
vi.mock('@/lib/ops/outbound-events', () => ({
  emitOpsEvent: async (...args: unknown[]) => {
    h.emitCalls.push(args)
  },
}))

import { POST } from './route'

type Res = { status: number; body: Record<string, unknown> }

function post(body: unknown) {
  return POST(
    new Request('http://t/api/payments/confirm-order', {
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
    apiKey: 'test-key',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
  }
}

function proofRow(partial: Record<string, unknown> = {}) {
  return {
    id: 'proof-1',
    account_id: 'acc-1',
    order_id: null,
    message_id: 'wamid.proof-1',
    conversation_id: 'conv-1',
    contact_id: 'contact-1',
    classification: 'unknown',
    amount_rs: 150,
    sender_number: '03123456789',
    sender_name: 'Test Sender',
    image_sha256: 'abc',
    image_bytes: 1234,
    vision_status: 'done',
    vision_error: null,
    matched: false,
    created_at: '2026-12-09T08:00:00Z',
    ...partial,
  }
}

function orderRow() {
  return {
    id: 'order-1',
    account_id: 'acc-1',
    contact_id: 'contact-1',
    conversation_id: 'conv-1',
    service_name: 'TikTok 1000 Likes',
    service_category: 'TikTok',
    quantity: 1,
    unit_price_rs: 150,
    total_rs: 150,
    status: 'order_placed',
    payment_proof_message_id: 'wamid.proof-1',
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.proofRow = proofRow()
  h.messages = [{ role: 'user', content: 'TikTok 1000 Likes chahiye' }]
  h.aiConfig = geminiConfig()
  h.aiDeal = {
    serviceName: 'TikTok 1000 Likes',
    quantity: 1,
    unitPriceRs: null,
    source: 'ai',
  }
  h.aiUsage = null
  h.serviceResult = {
    outcome: 'created',
    order: orderRow(),
    reviewCode: null,
    reviewDetail: null,
    dealSource: 'ai',
  }
  h.mirrorCalls = []
  h.emitCalls = []
  h.logCalls = []
})

describe('POST /api/payments/confirm-order', () => {
  it('requires message_id', async () => {
    const res = await post({})
    expect(res.status).toBe(400)
  })

  it('404s when the proof row is missing', async () => {
    h.proofRow = null
    const res = await post({ message_id: 'wamid.nope' })
    expect(res.status).toBe(404)
  })

  it('404s when the proof belongs to another account', async () => {
    h.proofRow = proofRow({ account_id: 'acc-other' })
    const res = await post({ message_id: 'wamid.proof-1' })
    expect(res.status).toBe(404)
  })

  it('refuses a non-payment image (vision said "other")', async () => {
    h.proofRow = proofRow({ classification: 'other' })
    const res = await post({ message_id: 'wamid.proof-1' })
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('not_a_payment_screenshot')
  })

  it('creates the order (201) and mirrors + emits for a clean order', async () => {
    const res = await post({ message_id: 'wamid.proof-1' })
    expect(res.status).toBe(201)
    expect(res.body.outcome).toBe('created')
    expect((res.body.order as { id: string }).id).toBe('order-1')
    expect(res.body.aiAvailable).toBe(true)
    expect(h.mirrorCalls).toHaveLength(1)
    expect(h.emitCalls).toHaveLength(1)
    expect(h.logCalls).toHaveLength(1)
  })

  it('returns 201 without mirroring for a needs-review order', async () => {
    h.serviceResult = {
      outcome: 'needs_review',
      order: { ...orderRow(), needs_review: true },
      reviewCode: 'amount_mismatch',
      reviewDetail: 'The payment screenshot shows Rs 500 but TikTok 1000 Likes × 1 is Rs 150.',
      dealSource: 'ai',
    }
    const res = await post({ message_id: 'wamid.proof-1' })
    expect(res.status).toBe(201)
    expect(res.body.outcome).toBe('needs_review')
    expect(res.body.reviewCode).toBe('amount_mismatch')
    expect(h.mirrorCalls).toHaveLength(0)
    expect(h.emitCalls).toHaveLength(1)
  })

  it('returns 200 without side effects when already created', async () => {
    h.serviceResult = {
      outcome: 'already_created',
      order: orderRow(),
      reviewCode: null,
      reviewDetail: null,
      dealSource: null,
    }
    const res = await post({ message_id: 'wamid.proof-1' })
    expect(res.status).toBe(200)
    expect(res.body.outcome).toBe('already_created')
    expect(h.mirrorCalls).toHaveLength(0)
    expect(h.emitCalls).toHaveLength(0)
  })

  it('proceeds without AI when no AI config exists', async () => {
    h.aiConfig = null
    const res = await post({ message_id: 'wamid.proof-1' })
    expect(res.status).toBe(201)
    expect(res.body.aiAvailable).toBe(false)
    expect(h.logCalls).toHaveLength(0)
  })
})
