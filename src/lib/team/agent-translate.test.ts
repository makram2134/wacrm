import { describe, it, expect } from 'vitest'
import { isAgentLanguage, validateTranslateInput } from './agent-translate'

describe('isAgentLanguage', () => {
  it('accepts ur and en only', () => {
    expect(isAgentLanguage('ur')).toBe(true)
    expect(isAgentLanguage('en')).toBe(true)
    expect(isAgentLanguage('ar')).toBe(false)
    expect(isAgentLanguage('')).toBe(false)
    expect(isAgentLanguage(null)).toBe(false)
    expect(isAgentLanguage(42)).toBe(false)
  })
})

describe('validateTranslateInput', () => {
  it('accepts text + target_language', () => {
    expect(
      validateTranslateInput({ text: '  mujhe order chahiye  ', target_language: 'en' }),
    ).toEqual({
      ok: true,
      input: { text: 'mujhe order chahiye', targetLanguage: 'en' },
    })
  })

  it('accepts the camelCase alias targetLanguage', () => {
    const result = validateTranslateInput({ text: 'hello', targetLanguage: 'ur' })
    expect(result.ok).toBe(true)
  })

  it('rejects a missing body, empty text, and a bad language', () => {
    expect(validateTranslateInput(null).ok).toBe(false)
    expect(validateTranslateInput({ target_language: 'en' }).ok).toBe(false)
    expect(validateTranslateInput({ text: '   ', target_language: 'en' }).ok).toBe(false)
    expect(validateTranslateInput({ text: 'hi', target_language: 'fr' }).ok).toBe(false)
  })

  it('rejects over-long text', () => {
    expect(
      validateTranslateInput({ text: 'x'.repeat(4001), target_language: 'en' }).ok,
    ).toBe(false)
    expect(
      validateTranslateInput({ text: 'x'.repeat(4000), target_language: 'en' }).ok,
    ).toBe(true)
  })
})
