import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

// decrypt is identity in tests so we don't depend on real ciphertext.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `plain:${v}`,
  encrypt: (v: string) => `enc:${v}`,
}))

import {
  createOrderViaRunner,
  findOrderRunnerAgent,
  ORDER_RUNNER_AGENT_NAME,
  type CreateOrderViaRunnerResult,
} from './order-runner'
import type { HierarchyTree } from './hierarchy'
import type { StorePriceEntry } from '../store-prices'
import type { PaymentVisionResult } from '../payments/vision'

const PRICES: StorePriceEntry[] = [
  { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [150] },
]

const VISION: PaymentVisionResult = {
  amount_rs: 150,
  sender_number: '03123456789',
  sender_name: 'Test Sender',
  is_payment_screenshot: true,
}

function treeWithRunner(withRunner: boolean): HierarchyTree {
  return {
    managers: [
      {
        id: 'm-orders',
        domain: 'orders',
        name: 'Orders manager',
        instructions: 'Orders.',
        isActive: true,
      },
    ],
    agents: withRunner
      ? [
          {
            id: 'a-runner',
            managerId: 'm-orders',
            name: ORDER_RUNNER_AGENT_NAME,
            instruction: 'Run orders.',
            apiKeyId: null,
            isActive: true,
            lastUsedAt: null,
            lastError: null,
            cooldownUntil: null,
          },
        ]
      : [],
    keys: [],
  }
}

/**
 * Fake Supabase client for the runner path: contacts lookup,
 * no open order, a successful insert, and the agent bookkeeping
 * updates (`markAgentUsed` / `markAgentFailed`).
 */
function fakeDb() {
  const agentUpdates: { id: string; values: Record<string, unknown> }[] = []
  const inserts: Record<string, unknown>[] = []
  let lastEqId: string | null = null
  let pendingUpdate: Record<string, unknown> | null = null
  const db = {
    from: (table: string) => {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: (_col: string, value: unknown) => {
          if (table === 'ai_agents') lastEqId = String(value)
          return chain
        },
        in: () => chain,
        limit: () => chain,
        order: () => Promise.resolve({ data: [], error: null }),
        insert: (payload: Record<string, unknown>) => {
          inserts.push(payload)
          return chain
        },
        update: (values: Record<string, unknown>) => {
          // `.update()` runs before `.eq('id', …)` — record the
          // bookkeeping when the chain is awaited, not here.
          pendingUpdate = values
          return chain
        },
        maybeSingle: () => {
          if (table === 'contacts') {
            return Promise.resolve({ data: { id: 'contact-1' }, error: null })
          }
          if (table === 'conversations') {
            return Promise.resolve({ data: { id: 'conv-1' }, error: null })
          }
          return Promise.resolve({ data: null, error: null })
        },
        single: () =>
          Promise.resolve({
            data: {
              id: 'order-1',
              account_id: 'acct-1',
              contact_id: 'contact-1',
              service_name: 'TikTok 1000 Likes',
              status: 'payment_done',
              total_rs: 150,
              quantity: 1,
              unit_price_rs: 150,
              payment_proof_message_id: 'wamid.proof-1',
            },
            error: null,
          }),
        then: (resolve: (v: unknown) => void) => {
          if (table === 'ai_agents' && lastEqId && pendingUpdate) {
            agentUpdates.push({ id: lastEqId, values: pendingUpdate })
            pendingUpdate = null
          }
          resolve({ data: null, error: null })
        },
      }
      return chain
    },
  } as unknown as SupabaseClient
  return { db, agentUpdates, inserts }
}

const INPUT = {
  accountId: 'acct-1',
  userId: 'user-1',
  contactId: 'contact-1',
  conversationId: 'conv-1',
  serviceName: 'TikTok 1000 Likes',
  paymentProofMessageId: 'wamid.proof-1',
  vision: VISION,
  paymentVerified: true,
}

describe('findOrderRunnerAgent', () => {
  it('finds the Order Runner agent by its chain name', () => {
    expect(findOrderRunnerAgent(treeWithRunner(true))).toEqual({
      managerId: 'm-orders',
      agentId: 'a-runner',
    })
  })

  it('returns null when no runner is configured', () => {
    expect(findOrderRunnerAgent(treeWithRunner(false))).toBeNull()
  })
})

describe('createOrderViaRunner', () => {
  it('creates the order through the shared function, attributed to the runner', async () => {
    const { db, agentUpdates } = fakeDb()
    const result: CreateOrderViaRunnerResult = await createOrderViaRunner(
      db,
      'acct-1',
      INPUT,
      {
        priceEntries: PRICES,
        sideEffects: false,
        hierarchy: treeWithRunner(true),
      },
    )
    expect(result.ok).toBe(true)
    expect(result.runnerAgentId).toBe('a-runner')
    if (!result.ok) return
    expect(result.order.status).toBe('payment_done')
    // The runner is marked used — the Orders manager sees it worked.
    expect(agentUpdates).toHaveLength(1)
    expect(agentUpdates[0].id).toBe('a-runner')
    expect(agentUpdates[0].values.last_used_at).toBeTruthy()
    expect(agentUpdates[0].values.last_error).toBeNull()
  })

  it('still creates the order when no runner is configured (fail-open)', async () => {
    const { db, agentUpdates } = fakeDb()
    const result = await createOrderViaRunner(db, 'acct-1', INPUT, {
      priceEntries: PRICES,
      sideEffects: false,
      hierarchy: treeWithRunner(false),
    })
    expect(result.ok).toBe(true)
    expect(result.runnerAgentId).toBeNull()
    expect(agentUpdates).toHaveLength(0)
  })

  it('never creates an order for an unconfirmed payment', async () => {
    const { db, agentUpdates } = fakeDb()
    const result = await createOrderViaRunner(
      db,
      'acct-1',
      { ...INPUT, paymentVerified: false },
      {
        priceEntries: PRICES,
        sideEffects: false,
        hierarchy: treeWithRunner(true),
      },
    )
    expect(result).toEqual({
      ok: false,
      error: 'payment_not_verified',
      runnerAgentId: 'a-runner',
    })
    // A validation rejection is not an agent failure — no cooldown.
    expect(agentUpdates).toHaveLength(0)
  })
})
