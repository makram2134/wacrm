import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

// decrypt is identity in tests so we don't depend on real ciphertext.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `plain:${v}`,
  encrypt: (v: string) => `enc:${v}`,
}))

import { AiError, type AiConfig } from './types'
import {
  DEFAULT_HEAD_INSTRUCTIONS,
  DEFAULT_MANAGERS,
  buildAgentSystemPrompt,
  inferManagerDomain,
  isAgentCoolingDown,
  loadHeadInstructions,
  loadHierarchy,
  pickAgentForDomain,
  runHeadTask,
  type AgentRow,
  type HierarchyTree,
  type ManagerRow,
} from './hierarchy'
import type { PoolKey } from './key-pool'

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

function manager(partial: Partial<ManagerRow> & { id: string }): ManagerRow {
  return {
    domain: 'sales',
    name: 'Sales manager',
    instructions: 'Sales manager instructions.',
    isActive: true,
    ...partial,
  }
}

function agent(partial: Partial<AgentRow> & { id: string }): AgentRow {
  return {
    managerId: 'm-sales',
    name: 'Agent',
    instruction: 'Do one job.',
    apiKeyId: null,
    isActive: true,
    lastUsedAt: null,
    lastError: null,
    cooldownUntil: null,
    ...partial,
  }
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

function tree(partial: Partial<HierarchyTree> = {}): HierarchyTree {
  return { managers: [], agents: [], keys: [], ...partial }
}

/** A fake Supabase client: `from(table)` resolves the canned rows. */
function fakeDb(opts: {
  managers?: Record<string, unknown>[]
  agents?: Record<string, unknown>[]
  head?: Record<string, unknown> | null
  missingTables?: string[]
}) {
  const updates: { table: string; values: Record<string, unknown> }[] = []
  const rowsFor = (table: string): unknown[] => {
    if (table === 'ai_managers') return opts.managers ?? []
    if (table === 'ai_agents') return opts.agents ?? []
    return []
  }
  const db = {
    from: (table: string) => {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        order: () =>
          opts.missingTables?.includes(table)
            ? Promise.resolve({
                data: null,
                error: { code: '42P01', message: 'does not exist' },
              })
            : Promise.resolve({ data: rowsFor(table), error: null }),
        maybeSingle: () =>
          Promise.resolve({
            data:
              table === 'ai_head_instructions' ? (opts.head ?? null) : null,
            error: null,
          }),
        update: (values: Record<string, unknown>) => {
          updates.push({ table, values })
          return chain
        },
        upsert: () => Promise.resolve({ data: null, error: null }),
        // Awaiting the bare chain (e.g. update().eq()) resolves empty.
        then: (resolve: (v: unknown) => void) =>
          resolve({ data: null, error: null }),
      }
      return chain
    },
  } as unknown as SupabaseClient
  return { db, updates }
}

describe('default instruction sets', () => {
  it('head instructions say routing-only, never the small jobs', () => {
    expect(DEFAULT_HEAD_INSTRUCTIONS).toMatch(/routing/i)
    expect(DEFAULT_HEAD_INSTRUCTIONS).toMatch(/never.*small job/i)
    expect(DEFAULT_HEAD_INSTRUCTIONS).toMatch(/never skip the manager layer/i)
  })

  it('covers exactly the five domains, one manager each', () => {
    expect(DEFAULT_MANAGERS.map((m) => m.domain).sort()).toEqual([
      'deals',
      'follow_ups',
      'orders',
      'sales',
      'support',
    ])
  })

  it('gives every agent exactly one job with no overlap in wording', () => {
    const jobs = DEFAULT_MANAGERS.flatMap((m) =>
      m.agents.map((a) => a.instruction),
    )
    // Seven default agents, each with a distinct ONE-job instruction.
    expect(jobs).toHaveLength(7)
    for (const job of jobs) {
      expect(job).toMatch(/ONE job/i)
      expect(job).toMatch(/NEVER/i)
      expect(job).toMatch(/hand .* back to your manager/i)
    }
    // No two agents share the same instruction.
    expect(new Set(jobs).size).toBe(jobs.length)
  })

  it('keeps price-quoting and service-explaining on different agents', () => {
    const sales = DEFAULT_MANAGERS.find((m) => m.domain === 'sales')!
    const [price, explainer] = sales.agents
    expect(price.instruction).toMatch(/price/i)
    expect(price.instruction).toMatch(/NEVER explain services/i)
    expect(explainer.instruction).toMatch(/NEVER quote a price/i)
  })
})

describe('inferManagerDomain', () => {
  it.each([
    ['What is the price of TikTok likes 1K?', 'sales'],
    ['kitne rupees?', 'sales'],
    ['Where is my order? tracking please', 'orders'],
    ['I want a discount on this bundle', 'deals'],
    ['Any offer running today?', 'deals'],
    ['Just following up on my last message', 'follow_ups'],
    ['This is not working, I have a problem', 'support'],
    ['Hello, I need help', 'support'],
    ['', 'support'],
  ])('"%s" → %s', (text, domain) => {
    expect(inferManagerDomain(text)).toBe(domain)
  })

  it('orders win over sales for "price of my order"', () => {
    expect(inferManagerDomain('What is the price of my order?')).toBe(
      'orders',
    )
  })
})

describe('pickAgentForDomain', () => {
  const salesManager = manager({ id: 'm-sales' })

  it('picks the least-recently-used healthy agent', () => {
    const stale = agent({ id: 'a-stale', lastUsedAt: '2026-12-01T00:00:00Z' })
    const fresh = agent({ id: 'a-fresh', lastUsedAt: '2026-12-08T10:00:00Z' })
    const picked = pickAgentForDomain(
      tree({ managers: [salesManager], agents: [fresh, stale] }),
      'sales',
    )
    expect(picked?.agent.id).toBe('a-stale')
  })

  it('skips cooling-down agents when a healthy one exists', () => {
    const cooling = agent({
      id: 'a-cool',
      cooldownUntil: new Date(Date.now() + 60_000).toISOString(),
    })
    const healthy = agent({ id: 'a-ok' })
    const picked = pickAgentForDomain(
      tree({ managers: [salesManager], agents: [cooling, healthy] }),
      'sales',
    )
    expect(picked?.agent.id).toBe('a-ok')
  })

  it('returns null when the domain has no manager or no agents', () => {
    expect(pickAgentForDomain(tree(), 'sales')).toBeNull()
    expect(
      pickAgentForDomain(tree({ managers: [salesManager] }), 'sales'),
    ).toBeNull()
    expect(
      pickAgentForDomain(
        tree({ managers: [salesManager], agents: [agent({ id: 'x' })] }),
        'orders',
      ),
    ).toBeNull()
  })

  it('isAgentCoolingDown treats an expired cooldown as healthy', () => {
    expect(
      isAgentCoolingDown(
        agent({
          id: 'x',
          cooldownUntil: new Date(Date.now() - 1000).toISOString(),
        }),
      ),
    ).toBe(false)
  })
})

describe('buildAgentSystemPrompt', () => {
  it('uses every level’s mind: head + manager + agent + boundaries', () => {
    const prompt = buildAgentSystemPrompt({
      baseSystemPrompt: 'Base reply guidelines.',
      headInstructions: 'HEAD-MIND',
      manager: manager({ id: 'm', instructions: 'MANAGER-MIND' }),
      agent: agent({ id: 'a', instruction: 'AGENT-ONE-JOB' }),
    })
    expect(prompt).toContain('Base reply guidelines.')
    expect(prompt).toContain('HEAD-MIND')
    expect(prompt).toContain('MANAGER-MIND')
    expect(prompt).toContain('AGENT-ONE-JOB')
    expect(prompt).toMatch(/do ONLY this one job/i)
    expect(prompt).toMatch(/handoff marker/i)
  })
})

describe('loadHierarchy / loadHeadInstructions', () => {
  it('loads managers + agents and falls back to the default head mind', async () => {
    const { db } = fakeDb({
      managers: [
        {
          id: 'm1',
          domain: 'sales',
          name: 'Sales manager',
          instructions: 'Sell.',
          is_active: true,
        },
      ],
      agents: [
        {
          id: 'a1',
          manager_id: 'm1',
          name: 'Price agent',
          instruction: 'Quote prices.',
          api_key_id: 'k1',
          is_active: true,
          last_used_at: null,
          last_error: null,
          cooldown_until: null,
        },
      ],
      head: null,
    })
    const hierarchy = await loadHierarchy(db, 'acct')
    expect(hierarchy.managers).toHaveLength(1)
    expect(hierarchy.agents[0].apiKeyId).toBe('k1')
    expect(await loadHeadInstructions(db, 'acct')).toBe(
      DEFAULT_HEAD_INSTRUCTIONS,
    )
  })

  it('returns an empty hierarchy when the tables are missing', async () => {
    const { db } = fakeDb({
      missingTables: ['ai_managers', 'ai_agents', 'ai_api_keys'],
    })
    expect(await loadHierarchy(db, 'acct')).toEqual({
      managers: [],
      agents: [],
      keys: [],
    })
  })
})

describe('runHeadTask', () => {
  const messages = [{ role: 'user' as const, content: 'What is the price?' }]
  const salesManager = manager({ id: 'm-sales' })
  const priceAgent = agent({
    id: 'a-price',
    managerId: 'm-sales',
    name: 'Price Quote agent',
    instruction: 'Your ONE job: quote prices.',
    apiKeyId: 'k1',
  })

  it('routes head → manager → agent and uses the agent’s own key first', async () => {
    const seen: string[] = []
    const seenPrompts: string[] = []
    const result = await runHeadTask({
      config: BASE_CONFIG,
      systemPrompt: 'Base.',
      messages,
      hierarchy: tree({
        managers: [salesManager],
        agents: [priceAgent],
        keys: [poolKey({ id: 'k1' })],
      }),
      headInstructions: 'HEAD-MIND',
      generate: async ({ config, systemPrompt }) => {
        seen.push(config.apiKey)
        seenPrompts.push(systemPrompt)
        return { text: 'Rs 150', handoff: false, usage: null }
      },
    })
    expect(result.routed).toBe('agent')
    expect(result.agentId).toBe('a-price')
    expect(result.managerDomain).toBe('sales')
    expect(result.fallbackUsed).toBe(false)
    expect(seen).toEqual(['plain:k1'])
    // Every level's mind reached the call.
    expect(seenPrompts[0]).toContain('HEAD-MIND')
    expect(seenPrompts[0]).toContain('Sales manager instructions.')
    expect(seenPrompts[0]).toContain('Your ONE job: quote prices.')
  })

  it('falls back to another key ONLY for that agent on 429 (429 simulation)', async () => {
    const k1 = poolKey({ id: 'k1' })
    const k2 = poolKey({ id: 'k2' })
    const seen: string[] = []
    const result = await runHeadTask({
      config: BASE_CONFIG,
      systemPrompt: 'Base.',
      messages,
      hierarchy: tree({
        managers: [salesManager],
        agents: [priceAgent],
        keys: [k1, k2],
      }),
      generate: async ({ config }) => {
        seen.push(config.apiKey)
        if (config.apiKey === 'plain:k1') {
          throw new AiError('rate limited', { code: 'rate_limited', status: 502 })
        }
        return { text: 'Rs 150', handoff: false, usage: null }
      },
    })
    expect(result.routed).toBe('agent')
    expect(result.fallbackUsed).toBe(true)
    // Agent's own key first, then the next pool key — primary untouched.
    expect(seen).toEqual(['plain:k1', 'plain:k2'])
  })

  it('goes head-direct through the pool when no agent owns the domain', async () => {
    const seen: string[] = []
    const result = await runHeadTask({
      config: BASE_CONFIG,
      systemPrompt: 'Base.',
      messages,
      hierarchy: tree(),
      poolKeys: [],
      generate: async ({ config }) => {
        seen.push(config.apiKey)
        return { text: 'hi', handoff: false, usage: null }
      },
    })
    expect(result.routed).toBe('head-direct')
    expect(result.agentId).toBeNull()
    expect(seen).toEqual(['primary-key'])
  })

  it('runs an agent with no key assigned on pool rotation', async () => {
    const keyless = agent({ id: 'a-free', managerId: 'm-sales', apiKeyId: null })
    const seen: string[] = []
    const result = await runHeadTask({
      config: BASE_CONFIG,
      systemPrompt: 'Base.',
      messages,
      hierarchy: tree({
        managers: [salesManager],
        agents: [keyless],
        keys: [poolKey({ id: 'k9' })],
      }),
      generate: async ({ config }) => {
        seen.push(config.apiKey)
        return { text: 'ok', handoff: false, usage: null }
      },
    })
    expect(result.routed).toBe('agent')
    expect(result.fallbackUsed).toBe(false)
    expect(seen).toEqual(['plain:k9'])
  })

  it('throws when every key fails, after bounded attempts', async () => {
    let attempts = 0
    await expect(
      runHeadTask({
        config: BASE_CONFIG,
        systemPrompt: 'Base.',
        messages,
        hierarchy: tree({
          managers: [salesManager],
          agents: [priceAgent],
          keys: [poolKey({ id: 'k1' })],
        }),
        generate: async () => {
          attempts += 1
          throw new AiError('rate limited', { code: 'rate_limited', status: 502 })
        },
      }),
    ).rejects.toThrow('rate limited')
    // Agent key + primary fallback = exactly 2 attempts.
    expect(attempts).toBe(2)
  })
})
