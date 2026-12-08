import { describe, it, expect } from 'vitest'
import { detectCustomerLanguage, languageInstruction } from './language'

describe('detectCustomerLanguage', () => {
  it('detects Roman Urdu / Hinglish from common words', () => {
    expect(detectCustomerLanguage('TikTok likes ki price kya hai?')).toBe('hinglish')
    expect(detectCustomerLanguage('mujhe 1000 followers chahiye')).toBe('hinglish')
    expect(detectCustomerLanguage('price kitne hai bhai')).toBe('hinglish')
    expect(detectCustomerLanguage('Assalam o alaikum, CapCut Pro chahiye')).toBe('hinglish')
  })

  it('detects plain English', () => {
    expect(detectCustomerLanguage('What is the price of TikTok likes?')).toBe('english')
    expect(detectCustomerLanguage('Hi, I need help with my order')).toBe('english')
    expect(detectCustomerLanguage('Thanks!')).toBe('english')
  })

  it('detects Urdu script', () => {
    expect(detectCustomerLanguage('ٹک ٹاک لائکس کی قیمت کیا ہے؟')).toBe('urdu')
    expect(detectCustomerLanguage('مجھے فالوورز چاہیے')).toBe('urdu')
  })

  it('defaults to English for empty or unrecognisable text', () => {
    expect(detectCustomerLanguage('')).toBe('english')
    expect(detectCustomerLanguage('   ')).toBe('english')
    expect(detectCustomerLanguage('12345')).toBe('english')
  })
})

describe('languageInstruction', () => {
  it('instructs a Roman Urdu reply for Hinglish', () => {
    const line = languageInstruction('hinglish')
    expect(line).toContain('Roman Urdu / Hinglish')
    expect(line).toContain('Latin script')
    expect(line).not.toContain('The customer wrote in Urdu')
  })

  it('instructs an Urdu-script reply for Urdu', () => {
    const line = languageInstruction('urdu')
    expect(line).toContain('Urdu')
    expect(line).toContain('Urdu script')
  })

  it('returns null for English — the scaffold already covers it', () => {
    expect(languageInstruction('english')).toBeNull()
  })
})
