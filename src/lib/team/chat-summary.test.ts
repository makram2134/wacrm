import { describe, it, expect } from 'vitest'
import { validateTeamSummaryInput } from './chat-summary'

describe('validateTeamSummaryInput', () => {
  it('accepts conversation_id', () => {
    expect(validateTeamSummaryInput({ conversation_id: 'conv-1' })).toEqual({
      ok: true,
      conversationId: 'conv-1',
    })
  })

  it('accepts the camelCase alias conversationId', () => {
    expect(validateTeamSummaryInput({ conversationId: 'conv-1' })).toEqual({
      ok: true,
      conversationId: 'conv-1',
    })
  })

  it('rejects a missing body and an empty id', () => {
    expect(validateTeamSummaryInput(null).ok).toBe(false)
    expect(validateTeamSummaryInput({}).ok).toBe(false)
    expect(validateTeamSummaryInput({ conversation_id: '   ' }).ok).toBe(false)
  })
})
