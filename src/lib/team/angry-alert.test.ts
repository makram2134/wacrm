import { describe, it, expect } from 'vitest'
import {
  ANGRY_BURST_COUNT,
  ANGRY_BURST_WINDOW_MS,
  isAngryAlert,
  isPaymentConfirmationText,
  scoreAngryMessage,
} from './angry-alert'

describe('isPaymentConfirmationText', () => {
  it('flags payment confirmations so they are never scored as anger', () => {
    expect(isPaymentConfirmationText('payment kar di hai')).toBe(true)
    expect(isPaymentConfirmationText('screenshot bhej di')).toBe(true)
    expect(isPaymentConfirmationText('paisa bhej diya, amount 500')).toBe(true)
    expect(isPaymentConfirmationText('Payment done, screenshot sent')).toBe(true)
  })

  it('does not flag ordinary frustrated text', () => {
    expect(isPaymentConfirmationText('where is my order?')).toBe(false)
    expect(isPaymentConfirmationText('refund my money')).toBe(false)
    expect(isPaymentConfirmationText('')).toBe(false)
    expect(isPaymentConfirmationText(null)).toBe(false)
  })
})

describe('scoreAngryMessage', () => {
  it('scores a payment confirmation as 0 and flags it skipped', () => {
    const result = scoreAngryMessage({
      message: { text: 'PAYMENT KAR DI HAI!!! screenshot bhej di' },
    })
    expect(result.score).toBe(0)
    expect(result.level).toBe('none')
    expect(result.skippedAsPaymentConfirmation).toBe(true)
  })

  it('scores plain text as none', () => {
    const result = scoreAngryMessage({
      message: { text: 'Hello, when will my order arrive?' },
    })
    expect(result.level).toBe('none')
    expect(result.reasons).toEqual([])
  })

  it('flags ALL CAPS shouting', () => {
    const result = scoreAngryMessage({
      message: { text: 'WHERE IS MY ORDER I HAVE BEEN WAITING' },
    })
    expect(result.reasons).toContain('all_caps')
    expect(result.score).toBeGreaterThanOrEqual(30)
  })

  it('flags abusive language strongly', () => {
    const result = scoreAngryMessage({
      message: { text: 'you are a scammer, bakwas service' },
    })
    expect(result.reasons).toContain('abusive_language')
    expect(result.score).toBeGreaterThanOrEqual(45)
  })

  it('flags frustration keywords', () => {
    const result = scoreAngryMessage({
      message: { text: 'I want a refund, this is a scam' },
    })
    expect(result.reasons).toContain('frustration_keywords')
  })

  it('flags punctuation bursts', () => {
    const result = scoreAngryMessage({
      message: { text: 'why no reply????' },
    })
    expect(result.reasons).toContain('punctuation_burst')
  })

  it('flags a message burst inside the window', () => {
    const now = Date.now()
    const recent = [0, 1, 2].map((i) => ({
      text: 'hello?',
      created_at: new Date(now - i * 60_000).toISOString(),
    }))
    const result = scoreAngryMessage({
      message: recent[0],
      recentCustomerMessages: recent,
    })
    expect(result.reasons).toContain('message_burst')
  })

  it('does not flag a burst spread over a long time', () => {
    const now = Date.now()
    const recent = [0, 1, 2].map((i) => ({
      text: 'hello?',
      created_at: new Date(now - i * 60 * 60_000).toISOString(),
    }))
    const result = scoreAngryMessage({
      message: recent[0],
      recentCustomerMessages: recent,
    })
    expect(result.reasons).not.toContain('message_burst')
  })

  it('caps the score at 100', () => {
    const result = scoreAngryMessage({
      message: {
        text: 'YOU SCAMMER IDIOT!!! REFUND NOW!!! WORST SERVICE EVER!!!',
      },
      recentCustomerMessages: Array.from({ length: ANGRY_BURST_COUNT }, (_, i) => ({
        text: 'hello?',
        created_at: new Date(Date.now() - i * 60_000).toISOString(),
      })),
    })
    expect(result.score).toBeLessThanOrEqual(100)
    expect(result.level).toBe('high')
  })

  it('treats the burst window constant honestly', () => {
    expect(ANGRY_BURST_WINDOW_MS).toBe(5 * 60 * 1000)
    expect(ANGRY_BURST_COUNT).toBe(3)
  })
})

describe('isAngryAlert', () => {
  it('alerts at the threshold and not below it', () => {
    expect(
      isAngryAlert({ score: 50, level: 'medium', reasons: [], skippedAsPaymentConfirmation: false }),
    ).toBe(true)
    expect(
      isAngryAlert({ score: 49, level: 'low', reasons: [], skippedAsPaymentConfirmation: false }),
    ).toBe(false)
  })
})
