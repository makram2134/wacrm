import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FALLBACK_PRICES } from '@/lib/store-prices'

const UUID_1 = '123e4567-e89b-12d3-a456-426614174000'
const UUID_2 = '123e4567-e89b-12d3-a456-426614174001'

const h = vi.hoisted(() => ({
  conversations: [] as { id: string }[],
  convError: null as unknown,
  single: { intent: true, serviceName: 'TikTok 1000 Likes', confidence: 'high' as const, messageId: 'msg-1' },
  batch: {} as Record<string, { intent: boolean; serviceName: string | null; confidence: 'high' | 'low' }>,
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
            maybeSingle: async () => ({
              data: h.conversations[0] ?? null,
              error: h.convError,
            }),
          }),
          in: async () => ({ data: h.conversations, error: h.convError }),
        }),
      }),
    },
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 500,
  }),
}))

vi.mock('@/lib/store-prices', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/store-prices')>()
  return {
    ...original,
    getStorePrices: async () => FALLBACK_PRICES,
  }
})

vi.mock('@/lib/ai/buying-intent-service', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/ai/buying-intent-service')>()
  return {
    ...original,
    getBuyingIntentForConversation: async () => h.single,
    getBuyingIntentsForConversations: async () => h.batch,
  }
})

import { GET as getSingle } from './route'
import { GET as getBatch } from './batch/route'

function get(url: string) {
  return { url } as unknown as Request
}

describe('GET /api/ai/buying-intent', () => {
  beforeEach(() => {
    h.conversations = [{ id: UUID_1 }]
    h.convError = null
  })

  it('returns the intent for the latest customer message', async () => {
    const res = await getSingle(
      get(`http://localhost/api/ai/buying-intent?conversation_id=${UUID_1}`),
    )
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      intent: true,
      serviceName: 'TikTok 1000 Likes',
      confidence: 'high',
      messageId: 'msg-1',
    })
  })

  it('400s when conversation_id is missing', async () => {
    const res = await getSingle(get('http://localhost/api/ai/buying-intent'))
    expect(res.status).toBe(400)
  })

  it('404s for a malformed id and for a conversation outside the account', async () => {
    const malformed = await getSingle(
      get('http://localhost/api/ai/buying-intent?conversation_id=nope'),
    )
    expect(malformed.status).toBe(404)
    h.conversations = []
    const missing = await getSingle(
      get(`http://localhost/api/ai/buying-intent?conversation_id=${UUID_1}`),
    )
    expect(missing.status).toBe(404)
  })
})

describe('GET /api/ai/buying-intent/batch', () => {
  beforeEach(() => {
    h.conversations = [{ id: UUID_1 }, { id: UUID_2 }]
    h.convError = null
    h.batch = {
      [UUID_1]: { intent: true, serviceName: 'TikTok 1000 Likes', confidence: 'high' },
      [UUID_2]: { intent: false, serviceName: null, confidence: 'low' },
    }
  })

  it('returns one result per requested id', async () => {
    const res = await getBatch(
      get(`http://localhost/api/ai/buying-intent/batch?ids=${UUID_1},${UUID_2}`),
    )
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      results: {
        [UUID_1]: { intent: true, serviceName: 'TikTok 1000 Likes', confidence: 'high' },
        [UUID_2]: { intent: false, serviceName: null, confidence: 'low' },
      },
    })
  })

  it('ignores invalid ids and fills no-intent for ids outside the account', async () => {
    h.conversations = [{ id: UUID_1 }]
    h.batch = {
      [UUID_1]: { intent: true, serviceName: 'TikTok 1000 Likes', confidence: 'high' },
    }
    const res = await getBatch(
      get(`http://localhost/api/ai/buying-intent/batch?ids=${UUID_1},${UUID_2},junk`),
    )
    expect(res.status).toBe(200)
    const results = (res.body as unknown as { results: Record<string, unknown> }).results
    expect(Object.keys(results).sort()).toEqual([UUID_1, UUID_2].sort())
    expect(results[UUID_2]).toEqual({
      intent: false,
      serviceName: null,
      confidence: 'low',
    })
  })

  it('400s when ids is missing', async () => {
    const res = await getBatch(get('http://localhost/api/ai/buying-intent/batch'))
    expect(res.status).toBe(400)
  })
})
