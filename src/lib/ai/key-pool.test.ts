import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

// decrypt is identity in tests so we don't depend on real ciphertext.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `plain:${v}`,
  encrypt: (v: string) => `enc:${v}`,
}))

import { AiError, type AiConfig } from './types'
import {
  loadKeyPool,
  orderPoolKeys,
  resolveKeyCandidates,
  isRetryableAiError,
  generateReplyWithPool,
  geminiPoolKeys,
  type PoolKey,
} from './key-pool'

const BASE_CONFIG: AiConfig = {
  provider: 'openai_compatible',
  model: 'gemini-2.5-flash',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
  apiKey: 'primary-key',
  systemPrompt: null,
  isActive: true,
  autoReplyEnabled: true,
  autoReplyMaxPerConversation: 3,
  handoffAgentId: null,
  embeddingsApiKey: null,
}

function poolKey(partial: Partial<PoolKey> & { id: string }): PoolKey {
  return {
    label: `key-${partial.id}`,
    provider: 'openai_compatible',
    model: 'gemini-2.5-flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    apiKey: `plain:${partial.id}`,
    lastUsedAt: null,
    lastError: null,
    cooldownUntil: null,
    isActive: true,
    ...partial,
  }
}

function dbReturningRows(rows: Record<string, unknown>[] | null, error: unknown = null) {
  const chain: Record<string, unknown> = {}
  chain.from = () => chain
  chain.select = () => chain
  chain.eq = () => chain
  chain.order = () => Promise.resolve({ data: rows, error })
  chain.update = () => chain
  chain.maybeSingle = () =>
    Promise.resolve({ data: rows?.[0] ?? null, error })
  return chain as unknown as SupabaseClient
}

describe('loadKeyPool', () => {
  it('decrypts rows and returns them in order', async () => {
    const db = dbReturningRows([
      {
        id: 'k1',
        label: 'Key 1',
        provider: 'openai_compatible',
        model: 'm1',
        base_url: 'https://example.com/v1',
        api_key: 'enc-k1',
        last_used_at: null,
        last_error: null,
        cooldown_until: null,
        is_active: true,
      },
    ])
    const keys = await loadKeyPool(db, 'acct')
    expect(keys).toHaveLength(1)
    expect(keys[0].apiKey).toBe('plain:enc-k1')
    expect(keys[0].label).toBe('Key 1')
  })

  it('returns [] when the table is missing (fragment not applied yet)', async () => {
    const db = dbReturningRows(null, { code: '42P01', message: 'does not exist' })
    expect(await loadKeyPool(db, 'acct')).toEqual([])
  })

  it('skips a corrupt row instead of failing the whole pool', async () => {
    // decrypt throws for this value — simulate via a throwing decrypt is
    // hard with the module mock, so use an empty api_key row instead.
    const db = dbReturningRows([
      {
        id: 'k1',
        label: 'Empty',
        provider: 'openai_compatible',
        model: null,
        base_url: null,
        api_key: '',
        last_used_at: null,
        last_error: null,
        cooldown_until: null,
        is_active: true,
      },
    ])
    expect(await loadKeyPool(db, 'acct')).toEqual([])
  })
})

describe('orderPoolKeys', () => {
  it('orders least-recently-used first', () => {
    const a = poolKey({ id: 'a', lastUsedAt: '2026-12-08T10:00:00Z' })
    const b = poolKey({ id: 'b', lastUsedAt: null })
    const c = poolKey({ id: 'c', lastUsedAt: '2026-12-08T09:00:00Z' })
    expect(orderPoolKeys([a, b, c]).map((k) => k.id)).toEqual(['b', 'c', 'a'])
  })

  it('puts cooling-down keys last but still in the list', () => {
    const healthy = poolKey({ id: 'h' })
    const cooling = poolKey({
      id: 'c',
      cooldownUntil: new Date(Date.now() + 60_000).toISOString(),
    })
    expect(orderPoolKeys([cooling, healthy]).map((k) => k.id)).toEqual([
      'h',
      'c',
    ])
  })

  it('treats an expired cooldown as healthy', () => {
    const key = poolKey({
      id: 'x',
      cooldownUntil: new Date(Date.now() - 1000).toISOString(),
    })
    expect(orderPoolKeys([key]).map((k) => k.id)).toEqual(['x'])
  })
})

describe('resolveKeyCandidates', () => {
  it('is just the primary key when the pool is empty', () => {
    const candidates = resolveKeyCandidates(BASE_CONFIG, [])
    expect(candidates).toHaveLength(1)
    expect(candidates[0].poolKeyId).toBeNull()
    expect(candidates[0].apiKey).toBe('primary-key')
  })

  it('puts pool keys first (rotated) and the primary key last', () => {
    const k1 = poolKey({ id: 'k1', lastUsedAt: '2026-12-08T10:00:00Z' })
    const k2 = poolKey({ id: 'k2', lastUsedAt: null })
    const candidates = resolveKeyCandidates(BASE_CONFIG, [k1, k2])
    expect(candidates.map((c) => c.poolKeyId)).toEqual(['k2', 'k1', null])
  })
})

describe('geminiPoolKeys', () => {
  it('keeps only generativelanguage-backed keys', () => {
    const gemini = poolKey({ id: 'g' })
    const other = poolKey({
      id: 'o',
      baseUrl: 'https://api.openai.com/v1',
      provider: 'openai',
    })
    expect(geminiPoolKeys([gemini, other]).map((k) => k.id)).toEqual(['g'])
  })
})

describe('isRetryableAiError', () => {
  it('retries 429, auth, timeout and network errors', () => {
    expect(
      isRetryableAiError(new AiError('x', { code: 'rate_limited', status: 502 })),
    ).toBe(true)
    expect(
      isRetryableAiError(new AiError('x', { code: 'invalid_key', status: 401 })),
    ).toBe(true)
    expect(
      isRetryableAiError(new AiError('x', { code: 'timeout', status: 504 })),
    ).toBe(true)
    expect(
      isRetryableAiError(new AiError('x', { code: 'network_error', status: 502 })),
    ).toBe(true)
  })

  it('retries 5xx provider errors but not 4xx ones', () => {
    expect(
      isRetryableAiError(new AiError('x', { code: 'provider_error', status: 503 })),
    ).toBe(true)
    expect(
      isRetryableAiError(new AiError('x', { code: 'provider_error', status: 400 })),
    ).toBe(false)
  })

  it('never retries validation / empty-response / unsupported errors', () => {
    for (const code of ['empty_response', 'invalid_base_url', 'unsupported_provider']) {
      expect(isRetryableAiError(new AiError('x', { code, status: 400 }))).toBe(false)
    }
    expect(isRetryableAiError(new Error('plain error'))).toBe(false)
  })
})

describe('generateReplyWithPool', () => {
  const messages = [{ role: 'user' as const, content: 'hello' }]

  it('uses the primary key directly when the pool is empty', async () => {
    const seen: string[] = []
    const result = await generateReplyWithPool({
      config: BASE_CONFIG,
      systemPrompt: 'sys',
      messages,
      poolKeys: [],
      generate: async ({ config }) => {
        seen.push(config.apiKey)
        return { text: 'hi', handoff: false, usage: null }
      },
    })
    expect(result.text).toBe('hi')
    expect(seen).toEqual(['primary-key'])
  })

  it('retries with the next key on 429 and succeeds (429 simulation)', async () => {
    const k1 = poolKey({ id: 'k1' })
    const k2 = poolKey({ id: 'k2' })
    const seen: string[] = []
    const result = await generateReplyWithPool({
      config: BASE_CONFIG,
      systemPrompt: 'sys',
      messages,
      poolKeys: [k1, k2],
      generate: async ({ config }) => {
        seen.push(config.apiKey)
        if (config.apiKey === 'plain:k1' || config.apiKey === 'plain:k2') {
          throw new AiError('rate limited', { code: 'rate_limited', status: 502 })
        }
        return { text: 'from-primary', handoff: false, usage: null }
      },
    })
    expect(result.text).toBe('from-primary')
    // k1, k2 (both 429) then the primary fallback.
    expect(seen).toEqual(['plain:k1', 'plain:k2', 'primary-key'])
  })

  it('rotates to the least-recently-used key first', async () => {
    const stale = poolKey({ id: 'stale', lastUsedAt: '2026-12-01T00:00:00Z' })
    const fresh = poolKey({ id: 'fresh', lastUsedAt: '2026-12-08T10:00:00Z' })
    const seen: string[] = []
    await generateReplyWithPool({
      config: BASE_CONFIG,
      systemPrompt: 'sys',
      messages,
      poolKeys: [fresh, stale],
      generate: async ({ config }) => {
        seen.push(config.apiKey)
        return { text: 'ok', handoff: false, usage: null }
      },
    })
    expect(seen).toEqual(['plain:stale'])
  })

  it('throws the last error when every key fails (bounded retries)', async () => {
    const k1 = poolKey({ id: 'k1' })
    let attempts = 0
    await expect(
      generateReplyWithPool({
        config: BASE_CONFIG,
        systemPrompt: 'sys',
        messages,
        poolKeys: [k1],
        generate: async () => {
          attempts += 1
          throw new AiError('rate limited', { code: 'rate_limited', status: 502 })
        },
      }),
    ).rejects.toThrow('rate limited')
    // Pool key + primary fallback = exactly 2 attempts, never infinite.
    expect(attempts).toBe(2)
  })

  it('does NOT retry a non-retryable error (bad model fails once)', async () => {
    const k1 = poolKey({ id: 'k1' })
    let attempts = 0
    await expect(
      generateReplyWithPool({
        config: BASE_CONFIG,
        systemPrompt: 'sys',
        messages,
        poolKeys: [k1],
        generate: async () => {
          attempts += 1
          throw new AiError('bad model', { code: 'empty_response', status: 502 })
        },
      }),
    ).rejects.toThrow('bad model')
    expect(attempts).toBe(1)
  })

  it('retries with the next key on an invalid (revoked) key', async () => {
    const k1 = poolKey({ id: 'k1' })
    const seen: string[] = []
    const result = await generateReplyWithPool({
      config: BASE_CONFIG,
      systemPrompt: 'sys',
      messages,
      poolKeys: [k1],
      generate: async ({ config }) => {
        seen.push(config.apiKey)
        if (config.apiKey === 'plain:k1') {
          throw new AiError('bad key', { code: 'invalid_key', status: 401 })
        }
        return { text: 'ok', handoff: false, usage: null }
      },
    })
    expect(result.text).toBe('ok')
    expect(seen).toEqual(['plain:k1', 'primary-key'])
  })
})
