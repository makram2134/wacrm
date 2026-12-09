import { describe, it, expect, vi, beforeEach } from 'vitest'
import { isOwnerSendBlockedByAi } from './owner-send-guard'

// ---------------------------------------------------------------------------
// Owner lockout while AI is ON (Part 3) — server guard unit tests.
//
// The guard re-runs the effective AI-on computation (`isAiToggleOn`)
// server-side so a stale client can't double-reply next to the bot.
// Fail-open ONLY on a DB lookup error: any failed lookup lets the
// send through (logged), a successful lookup showing AI on blocks it.
// ---------------------------------------------------------------------------

interface Scenario {
  aiConfig?: { is_active: boolean; auto_reply_enabled: boolean } | null
  aiConfigError?: boolean
  automations?: Array<{ id: string }>
  automationsError?: boolean
  supportTag?: { id: string } | null
  contactTagCount?: number
}

const scenario: Scenario = {}

function chainFor(table: string) {
  const terminal = () => {
    switch (table) {
      case 'ai_configs':
        return Promise.resolve({
          data: scenario.aiConfig ?? null,
          error: scenario.aiConfigError
            ? { message: 'db down' }
            : null,
        })
      case 'automations':
        return Promise.resolve({
          data: scenario.automations ?? [],
          error: scenario.automationsError
            ? { message: 'db down' }
            : null,
        })
      case 'tags':
        return Promise.resolve({
          data: scenario.supportTag ?? null,
          error: null,
        })
      case 'contact_tags':
        return Promise.resolve({
          data: [],
          count: scenario.contactTagCount ?? 0,
          error: null,
        })
      default:
        return Promise.resolve({ data: null, error: null })
    }
  }
  const chain: Record<string, unknown> = {}
  const self = () => chain
  for (const m of ['select', 'eq', 'in', 'ilike', 'limit']) {
    chain[m] = vi.fn(self)
  }
  chain.maybeSingle = vi.fn(terminal)
  chain.then = (resolve: (v: unknown) => unknown) =>
    terminal().then(resolve)
  return chain
}

const db = {
  from: vi.fn((table: string) => chainFor(table)),
}

const BASE_CONV = {
  ai_autoreply_disabled: false,
  ai_autoreply_override: false,
  assigned_agent_id: null,
  contact_id: 'contact-1',
}

beforeEach(() => {
  scenario.aiConfig = { is_active: true, auto_reply_enabled: true }
  scenario.aiConfigError = false
  scenario.automations = []
  scenario.automationsError = false
  scenario.supportTag = null
  scenario.contactTagCount = 0
  vi.clearAllMocks()
})

describe('isOwnerSendBlockedByAi', () => {
  it('blocks when AI is effectively ON (unpinned, unassigned, no automations)', async () => {
    await expect(
      isOwnerSendBlockedByAi({
        db: db as never,
        accountId: 'acct-1',
        conversation: BASE_CONV,
      }),
    ).resolves.toBe(true)
  })

  it('blocks when the chat is pinned ON even with active automations', async () => {
    scenario.automations = [{ id: 'auto-1' }]
    await expect(
      isOwnerSendBlockedByAi({
        db: db as never,
        accountId: 'acct-1',
        conversation: { ...BASE_CONV, ai_autoreply_override: true },
      }),
    ).resolves.toBe(true)
  })

  it('blocks in a Support-mode chat even with an assigned agent', async () => {
    scenario.supportTag = { id: 'tag-support' }
    scenario.contactTagCount = 1
    await expect(
      isOwnerSendBlockedByAi({
        db: db as never,
        accountId: 'acct-1',
        conversation: { ...BASE_CONV, assigned_agent_id: 'user-1' },
      }),
    ).resolves.toBe(true)
  })

  it('releases when the bot was handed off / paused on this chat (disabled=true)', async () => {
    await expect(
      isOwnerSendBlockedByAi({
        db: db as never,
        accountId: 'acct-1',
        conversation: { ...BASE_CONV, ai_autoreply_disabled: true },
      }),
    ).resolves.toBe(false)
  })

  it('releases when account auto-reply is off (no ai_configs row)', async () => {
    scenario.aiConfig = null
    await expect(
      isOwnerSendBlockedByAi({
        db: db as never,
        accountId: 'acct-1',
        conversation: BASE_CONV,
      }),
    ).resolves.toBe(false)
  })

  it('releases when account auto-reply is disabled for the account', async () => {
    scenario.aiConfig = { is_active: true, auto_reply_enabled: false }
    await expect(
      isOwnerSendBlockedByAi({
        db: db as never,
        accountId: 'acct-1',
        conversation: BASE_CONV,
      }),
    ).resolves.toBe(false)
  })

  it('releases when a human owns the thread and it is not pinned on', async () => {
    await expect(
      isOwnerSendBlockedByAi({
        db: db as never,
        accountId: 'acct-1',
        conversation: { ...BASE_CONV, assigned_agent_id: 'user-1' },
      }),
    ).resolves.toBe(false)
  })

  it('releases when active message automations stand the bot down (unpinned)', async () => {
    scenario.automations = [{ id: 'auto-1' }]
    await expect(
      isOwnerSendBlockedByAi({
        db: db as never,
        accountId: 'acct-1',
        conversation: BASE_CONV,
      }),
    ).resolves.toBe(false)
  })

  it('fails OPEN when the ai_configs lookup errors (send allowed, never a block)', async () => {
    scenario.aiConfigError = true
    await expect(
      isOwnerSendBlockedByAi({
        db: db as never,
        accountId: 'acct-1',
        conversation: BASE_CONV,
      }),
    ).resolves.toBe(false)
  })

  it('fails OPEN when the automations lookup errors', async () => {
    scenario.automationsError = true
    await expect(
      isOwnerSendBlockedByAi({
        db: db as never,
        accountId: 'acct-1',
        conversation: BASE_CONV,
      }),
    ).resolves.toBe(false)
  })
})
