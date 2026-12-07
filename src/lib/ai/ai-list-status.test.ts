import { describe, expect, it } from 'vitest'
import { isSupportContact, resolveAiListStatus } from './ai-list-status'

const row = {
  disabled: false,
  assignedAgentId: null,
  override: false,
  supportMode: false,
}

describe('resolveAiListStatus — list indicator agrees with the header switch', () => {
  it('shows AI for an unpaused, unassigned chat with no automations', () => {
    expect(
      resolveAiListStatus(
        { autoReplyOn: true, hasActiveMessageAutomations: false },
        row,
      ),
    ).toBe('ai')
  })

  it('shows Handover for a paused chat', () => {
    expect(
      resolveAiListStatus(
        { autoReplyOn: true, hasActiveMessageAutomations: false },
        { ...row, disabled: true },
      ),
    ).toBe('handover')
  })

  it('shows Handover where automations stand the bot down', () => {
    expect(
      resolveAiListStatus(
        { autoReplyOn: true, hasActiveMessageAutomations: true },
        row,
      ),
    ).toBe('handover')
  })

  it('shows AI for a pinned-on chat despite automations and an assignee', () => {
    expect(
      resolveAiListStatus(
        { autoReplyOn: true, hasActiveMessageAutomations: true },
        { ...row, override: true, assignedAgentId: 'agent-9' },
      ),
    ).toBe('ai')
  })

  it('shows AI for a Support-mode chat despite automations', () => {
    expect(
      resolveAiListStatus(
        { autoReplyOn: true, hasActiveMessageAutomations: true },
        { ...row, supportMode: true },
      ),
    ).toBe('ai')
  })

  it('hides the indicator when the account-level switch is off', () => {
    expect(
      resolveAiListStatus(
        { autoReplyOn: false, hasActiveMessageAutomations: false },
        row,
      ),
    ).toBe('hidden')
  })

  it('hides the indicator while the account status is still loading', () => {
    expect(resolveAiListStatus(null, row)).toBe('hidden')
  })
})

describe('isSupportContact — Support tag from the embedded list-row tags', () => {
  it('matches the Support tag', () => {
    expect(isSupportContact([{ name: 'Support' }])).toBe(true)
  })

  it('matches case-insensitively, like the server-side ilike check', () => {
    expect(isSupportContact([{ name: 'support' }, { name: 'VIP' }])).toBe(true)
  })

  it('is false without the tag, and null-safe', () => {
    expect(isSupportContact([{ name: 'VIP' }])).toBe(false)
    expect(isSupportContact([])).toBe(false)
    expect(isSupportContact(null)).toBe(false)
    expect(isSupportContact(undefined)).toBe(false)
  })
})
