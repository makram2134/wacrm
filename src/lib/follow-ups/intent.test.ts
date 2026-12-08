import { describe, it, expect } from 'vitest'
import {
  detectBusyPaymentIntent,
  isPaymentConfirmation,
} from './intent'

describe('detectBusyPaymentIntent — the 4 example phrases', () => {
  it.each([
    ['main thoda busy hoon', 'busy'],
    ['Main thoda busy hoon, baad mein baat karta hoon', 'busy'],
    ['main aapko batata hoon', 'busy'],
    ['Main aapko batata hoon, thodi der mein', 'busy'],
    ['main payment karta hoon', 'payment_pending'],
    ['Main payment karta hoon, thoda wait karein', 'payment_pending'],
    ['thodi der mein confirm karta hoon', 'payment_pending'],
    ['Thodi der mein confirm karta hoon, please wait', 'payment_pending'],
  ])('classifies %s as %s', (text, expected) => {
    expect(detectBusyPaymentIntent(text)).toBe(expected)
  })
})

describe('detectBusyPaymentIntent — variants', () => {
  it.each([
    ["i'm busy right now", 'busy'],
    ['I am busy, will let you know', 'busy'],
    ['bata dunga kal', 'busy'],
    ['baad mein batata hoon', 'busy'],
    ['will tell you tomorrow', 'busy'],
    ['payment kar dunga', 'payment_pending'],
    ['main payment kar raha hoon', 'payment_pending'],
    ['I will pay in an hour', 'payment_pending'],
    ['confirm kar dunga', 'payment_pending'],
    ['will confirm in a bit', 'payment_pending'],
    ['thodi der mein batata hoon', 'busy'],
  ])('classifies %s as %s', (text, expected) => {
    expect(detectBusyPaymentIntent(text)).toBe(expected)
  })

  it('ignores ordinary messages', () => {
    for (const text of [
      'hello',
      'TikTok 1K Likes ki price kya hai?',
      'ok thanks',
      'mujhe order karna hai',
      '',
      '   ',
    ]) {
      expect(detectBusyPaymentIntent(text)).toBeNull()
    }
  })
})

describe('isPaymentConfirmation — confirmations are NEVER intent', () => {
  it.each([
    'payment kar diya hai',
    'maine payment kar diya',
    'payment bhej diya, screenshot bhej raha hoon',
    'paisa de diya hai',
    'payment done',
    'screenshot bhej di hai',
    'amount sent kar diya',
    'paid, screenshot attached',
  ])('treats %s as a confirmation', (text) => {
    expect(isPaymentConfirmation(text)).toBe(true)
    // And the intent detector must not claim it either.
    expect(detectBusyPaymentIntent(text)).toBeNull()
  })

  it('does not treat future-tense promises as confirmations', () => {
    for (const text of [
      'main payment karta hoon',
      'payment kar dunga',
      'thodi der mein confirm karta hoon',
    ]) {
      expect(isPaymentConfirmation(text)).toBe(false)
    }
  })
})
