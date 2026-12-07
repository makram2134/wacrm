import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { AiConfig } from './types'

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  /** Result of the ai_configs master-switch read. */
  flagResult: { data: { auto_pin_new_contacts: true }, error: null } as {
    data: { auto_pin_new_contacts?: boolean | null } | null
    error: { message: string } | null
  },
  /** Rows the conditional pin UPDATE matches. */
  updateResult: { data: [{ id: 'conv-1' }], error: null } as {
    data: { id: string }[] | null
    error: { message: string } | null
  },
  calls: [] as Array<{ method: string; args: unknown[] }>,
  updatePatches: [] as Array<Record<string, unknown>>,
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))

import {
  isAutoPinNewContactsEnabled,
  maybeAutoPinAiForNewContact,
} from './auto-pin'

/**
 * Minimal Supabase-shaped fake, one chain per table. The ai_configs
 * read is select().eq().maybeSingle(); the pin is an
 * update().eq().eq().eq().select() chain. Both record their calls
 * so the tests can assert the exact guards (tenancy, paused check).
 */
function makeDb() {
  const flagChain: Record<string, (...args: unknown[]) => unknown> = {}
  flagChain.select = (...args: unknown[]) => {
    h.calls.push({ method: 'select', args })
    return flagChain
  }
  flagChain.eq = (...args: unknown[]) => {
    h.calls.push({ method: 'eq', args })
    return flagChain
  }
  flagChain.maybeSingle = () => Promise.resolve(h.flagResult)

  const updateChain: Record<string, (...args: unknown[]) => unknown> = {}
  updateChain.eq = (...args: unknown[]) => {
    h.calls.push({ method: 'eq', args })
    return updateChain
  }
  updateChain.select = () => Promise.resolve(h.updateResult)

  const db = {
    from: (table: string) => {
      if (table === 'ai_configs') return flagChain
      // conversations
      return {
        update: (patch: Record<string, unknown>) => {
          h.updatePatches.push(patch)
          return updateChain
        },
      }
    },
  }
  return db as unknown as Parameters<
    typeof maybeAutoPinAiForNewContact
  >[0]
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

beforeEach(() => {
  vi.clearAllMocks()
  h.flagResult = { data: { auto_pin_new_contacts: true }, error: null }
  h.updateResult = { data: [{ id: 'conv-1' }], error: null }
  h.calls = []
  h.updatePatches = []
  h.loadAiConfig.mockResolvedValue(aiConfig())
})

describe('isAutoPinNewContactsEnabled', () => {
  it('returns true when the master switch is on', async () => {
    await expect(isAutoPinNewContactsEnabled(makeDb(), 'acc-1')).resolves.toBe(
      true,
    )
  })

  it('returns false when the master switch is off', async () => {
    h.flagResult = { data: { auto_pin_new_contacts: false }, error: null }
    await expect(isAutoPinNewContactsEnabled(makeDb(), 'acc-1')).resolves.toBe(
      false,
    )
  })

  it('defaults to true when the lookup errors (migration 064 not applied yet)', async () => {
    h.flagResult = { data: null, error: { message: 'column does not exist' } }
    await expect(isAutoPinNewContactsEnabled(makeDb(), 'acc-1')).resolves.toBe(
      true,
    )
  })

  it('defaults to true when there is no ai_configs row', async () => {
    h.flagResult = { data: null, error: null }
    await expect(isAutoPinNewContactsEnabled(makeDb(), 'acc-1')).resolves.toBe(
      true,
    )
  })
})

describe('maybeAutoPinAiForNewContact', () => {
  const ON = {
    ai_autoreply_disabled: false,
    ai_autoreply_override: true,
    assigned_agent_id: null,
    ai_reply_count: 0,
    ai_handoff_summary: null,
  }

  it('pins a new contact chat with the same writes as a manual pin ON', async () => {
    const pinned = await maybeAutoPinAiForNewContact(
      makeDb(),
      'acc-1',
      'conv-1',
    )
    expect(pinned).toBe(true)
    expect(h.updatePatches).toEqual([ON])
    expect(h.calls).toContainEqual({
      method: 'eq',
      args: ['account_id', 'acc-1'],
    })
    expect(h.calls).toContainEqual({ method: 'eq', args: ['id', 'conv-1'] })
    // The pin must never override a thread the user took over.
    expect(h.calls).toContainEqual({
      method: 'eq',
      args: ['ai_autoreply_disabled', false],
    })
  })

  it('does not pin when the master switch is off', async () => {
    h.flagResult = { data: { auto_pin_new_contacts: false }, error: null }
    const pinned = await maybeAutoPinAiForNewContact(
      makeDb(),
      'acc-1',
      'conv-1',
    )
    expect(pinned).toBe(false)
    expect(h.updatePatches).toEqual([])
  })

  it('does not pin when there is no AI config', async () => {
    h.loadAiConfig.mockResolvedValue(null)
    const pinned = await maybeAutoPinAiForNewContact(
      makeDb(),
      'acc-1',
      'conv-1',
    )
    expect(pinned).toBe(false)
    expect(h.updatePatches).toEqual([])
  })

  it('does not pin when the AI master switch is off', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ isActive: false }))
    const pinned = await maybeAutoPinAiForNewContact(
      makeDb(),
      'acc-1',
      'conv-1',
    )
    expect(pinned).toBe(false)
    expect(h.updatePatches).toEqual([])
  })

  it('does not pin when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    const pinned = await maybeAutoPinAiForNewContact(
      makeDb(),
      'acc-1',
      'conv-1',
    )
    expect(pinned).toBe(false)
    expect(h.updatePatches).toEqual([])
  })

  it('does not pin (and reports false) when the thread is paused', async () => {
    // The conditional UPDATE matches no row: the user took over.
    h.updateResult = { data: [], error: null }
    const pinned = await maybeAutoPinAiForNewContact(
      makeDb(),
      'acc-1',
      'conv-1',
    )
    expect(pinned).toBe(false)
  })

  it('reports true for an already-pinned chat (the update still matches)', async () => {
    const pinned = await maybeAutoPinAiForNewContact(
      makeDb(),
      'acc-1',
      'conv-1',
    )
    expect(pinned).toBe(true)
    expect(h.updatePatches).toEqual([ON])
  })

  it('fails closed (no pin, no throw) when the update errors', async () => {
    h.updateResult = { data: null, error: { message: 'boom' } }
    const pinned = await maybeAutoPinAiForNewContact(
      makeDb(),
      'acc-1',
      'conv-1',
    )
    expect(pinned).toBe(false)
  })

  it('fails closed when loading the AI config throws', async () => {
    h.loadAiConfig.mockRejectedValue(new Error('decrypt failed'))
    const pinned = await maybeAutoPinAiForNewContact(
      makeDb(),
      'acc-1',
      'conv-1',
    )
    expect(pinned).toBe(false)
    expect(h.updatePatches).toEqual([])
  })
})
