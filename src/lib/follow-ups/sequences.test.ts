import { describe, it, expect } from 'vitest'
import {
  buildSequenceText,
  firstStepDelayMs,
  hasNextStep,
  isDetailsMessage,
  isSequenceKind,
  maxSteps,
  messageHasServiceContext,
  nextStepDelayMs,
  stepFireTimesMs,
} from './sequences'
import { FALLBACK_PRICES } from '@/lib/store-prices'

const MIN = 60 * 1000
const HOUR = 60 * MIN

describe('sequence timing', () => {
  it('silent: 10 min, then +5 min, then +30 min, then 30-min / 1-hour gaps', () => {
    expect(firstStepDelayMs('silent_after_details')).toBe(10 * MIN)
    expect(nextStepDelayMs('silent_after_details', 1)).toBe(5 * MIN)
    expect(nextStepDelayMs('silent_after_details', 2)).toBe(30 * MIN)
    expect(nextStepDelayMs('silent_after_details', 3)).toBe(30 * MIN)
    expect(nextStepDelayMs('silent_after_details', 4)).toBe(HOUR)
    expect(nextStepDelayMs('silent_after_details', 11)).toBe(HOUR)
    // Step fire times from the trigger: 10m, 15m, 45m, 1h15m, 2h15m.
    const times = stepFireTimesMs('silent_after_details')
    expect(times.slice(0, 5)).toEqual([10 * MIN, 15 * MIN, 45 * MIN, 75 * MIN, 135 * MIN])
    expect(times).toHaveLength(maxSteps('silent_after_details'))
  })

  it('busy: 6 hours, then +24 hours, and only 2 steps', () => {
    expect(firstStepDelayMs('busy_payment_pending')).toBe(6 * HOUR)
    expect(nextStepDelayMs('busy_payment_pending', 1)).toBe(24 * HOUR)
    expect(maxSteps('busy_payment_pending')).toBe(2)
    expect(stepFireTimesMs('busy_payment_pending')).toEqual([6 * HOUR, 30 * HOUR])
  })

  it('hasNextStep stops at the cap', () => {
    expect(hasNextStep('silent_after_details', 11)).toBe(true)
    expect(hasNextStep('silent_after_details', 12)).toBe(false)
    expect(hasNextStep('busy_payment_pending', 1)).toBe(true)
    expect(hasNextStep('busy_payment_pending', 2)).toBe(false)
  })

  it('isSequenceKind accepts only the two new kinds', () => {
    expect(isSequenceKind('silent_after_details')).toBe(true)
    expect(isSequenceKind('busy_payment_pending')).toBe(true)
    expect(isSequenceKind('price_question')).toBe(false)
    expect(isSequenceKind('abandoned_order')).toBe(false)
    expect(isSequenceKind(null)).toBe(false)
  })
})

describe('buildSequenceText', () => {
  it('step 1 silent names the service in the owner’s tone, with no price', () => {
    const text = buildSequenceText('silent_after_details', 1, 'TikTok 1000 Likes')
    expect(text).toContain('TikTok 1000 Likes')
    expect(text).toContain('complete details share kar di hain')
    expect(text).toContain('InshaAllah')
    expect(text).not.toMatch(/Rs\s*\d/)
  })

  it('falls back to a generic service phrase when no service is known', () => {
    const text = buildSequenceText('silent_after_details', 1, null)
    expect(text).toContain('service ki complete details')
    expect(text).not.toContain('null')
  })

  it('later silent steps vary and stay gentle, never forcing', () => {
    const step2 = buildSequenceText('silent_after_details', 2, 'TikTok 1000 Likes')
    const step3 = buildSequenceText('silent_after_details', 3, 'TikTok 1000 Likes')
    const step5 = buildSequenceText('silent_after_details', 5, 'TikTok 1000 Likes')
    expect(new Set([step2, step3, step5]).size).toBe(3)
    expect(step3).toContain('Koi pressure nahi')
    for (const t of [step2, step3, step5]) {
      expect(t).not.toMatch(/Rs\s*\d/)
    }
  })

  it('busy steps acknowledge the promise without pressure or prices', () => {
    const step1 = buildSequenceText('busy_payment_pending', 1, 'TikTok 1000 Likes')
    const step2 = buildSequenceText('busy_payment_pending', 2, null)
    expect(step1).toContain('koi jaldi nahi')
    expect(step1).not.toMatch(/Rs\s*\d/)
    expect(step2).not.toMatch(/Rs\s*\d/)
    expect(step1).not.toBe(step2)
  })
})

describe('isDetailsMessage', () => {
  it('matches an outbound message naming a real service with a rupee price', () => {
    expect(
      isDetailsMessage(
        'TikTok 1000 Likes — Rs 150. Order karne ke liye reply karein!',
        FALLBACK_PRICES,
      ),
    ).toBe(true)
  })

  it('rejects a service mention with no price', () => {
    expect(isDetailsMessage('TikTok 1000 Likes kaisa rahega?', FALLBACK_PRICES)).toBe(false)
  })

  it('rejects a price with no real service', () => {
    expect(isDetailsMessage('Ye Rs 150 mein milega, bata dein', FALLBACK_PRICES)).toBe(false)
  })

  it('rejects empty / unrelated text', () => {
    expect(isDetailsMessage('', FALLBACK_PRICES)).toBe(false)
    expect(isDetailsMessage('Salam! Kaise hain aap?', FALLBACK_PRICES)).toBe(false)
  })
})

describe('messageHasServiceContext', () => {
  it('matches a real service, a price question, or a bare category word', () => {
    expect(messageHasServiceContext('TikTok 1K Likes ki price kya hai?', FALLBACK_PRICES)).toBe(true)
    expect(messageHasServiceContext('kitne ka hai?', FALLBACK_PRICES)).toBe(true)
    expect(messageHasServiceContext('mujhe tiktok chahiye', FALLBACK_PRICES)).toBe(true)
  })

  it('rejects unrelated chat', () => {
    expect(messageHasServiceContext('main thoda busy hoon', FALLBACK_PRICES)).toBe(false)
    expect(messageHasServiceContext('hello, thanks', FALLBACK_PRICES)).toBe(false)
  })
})
