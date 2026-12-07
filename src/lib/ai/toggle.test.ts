import { describe, expect, it } from 'vitest'
import { isAiToggleOn, type AiToggleStateInput } from './toggle'

function input(overrides: Partial<AiToggleStateInput> = {}): AiToggleStateInput {
  return {
    accountAutoReplyOn: true,
    disabled: false,
    assignedAgentId: null,
    override: false,
    supportMode: false,
    hasActiveMessageAutomations: false,
    ...overrides,
  }
}

describe('isAiToggleOn — effective per-chat AI state', () => {
  it('is ON for an unpaused, unassigned chat with no automations', () => {
    expect(isAiToggleOn(input())).toBe(true)
  })

  it('is OFF when the account-level auto-reply switch is off', () => {
    expect(isAiToggleOn(input({ accountAutoReplyOn: false }))).toBe(false)
  })

  it('is OFF when the bot is paused on this thread (Take over / handoff)', () => {
    expect(isAiToggleOn(input({ disabled: true, override: true }))).toBe(false)
  })

  it('is OFF when a human owns the thread', () => {
    expect(isAiToggleOn(input({ assignedAgentId: 'agent-9' }))).toBe(false)
  })

  it('is OFF by default where message-level automations stand the bot down', () => {
    expect(
      isAiToggleOn(input({ hasActiveMessageAutomations: true })),
    ).toBe(false)
  })

  it('is ON for a pinned-on chat despite active automations', () => {
    expect(
      isAiToggleOn(input({ hasActiveMessageAutomations: true, override: true })),
    ).toBe(true)
  })

  it('is ON for a pinned-on chat despite a human assignee', () => {
    expect(
      isAiToggleOn(
        input({ override: true, assignedAgentId: 'agent-9' }),
      ),
    ).toBe(true)
  })

  it('is ON for a Support-mode chat despite automations and an assignee', () => {
    expect(
      isAiToggleOn(
        input({
          supportMode: true,
          hasActiveMessageAutomations: true,
          assignedAgentId: 'agent-9',
        }),
      ),
    ).toBe(true)
  })

  it('defaults to the current effective state — nothing is pinned on by default', () => {
    // A fresh row (override false, not disabled) in an account with
    // automations shows OFF: flipping the switch is what opts in.
    expect(
      isAiToggleOn(input({ hasActiveMessageAutomations: true })),
    ).toBe(false)
    expect(isAiToggleOn(input())).toBe(true)
  })
})
