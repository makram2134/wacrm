import { describe, it, expect } from 'vitest'
import { isPriceQuestion, hasPriceIntent } from './detection'
import { FALLBACK_PRICES } from '@/lib/store-prices'

describe('hasPriceIntent', () => {
  it.each([
    'TikTok 1K Likes ki price kya hai?',
    'price?',
    'What is the price of Instagram followers?',
    'kitne ka hai?',
    'How much for 1000 views?',
    'rate batao',
    'charges kya hain?',
    'Rs 150?',
    'CapCut Pro ka cost kya hai',
  ])('detects price intent: %s', (text) => {
    expect(hasPriceIntent(text)).toBe(true)
  })

  it.each([
    'TikTok 1K Likes',
    'hello',
    'Rs 150 de dunga',
    'I want TikTok likes',
    'ok thanks',
    '?',
    '',
    '   ',
  ])('rejects non-price text: %s', (text) => {
    expect(hasPriceIntent(text)).toBe(false)
  })
})

describe('isPriceQuestion', () => {
  it('matches a real service + price intent', () => {
    const { entry } = isPriceQuestion('TikTok 1K Likes ki price kya hai?', FALLBACK_PRICES)
    expect(entry?.name).toBe('TikTok 1000 Likes')
  })

  it('matches a scaled service name (1K → 1000, 10K → 10000)', () => {
    const { entry } = isPriceQuestion('TikTok 10K views price?', FALLBACK_PRICES)
    expect(entry?.name).toBe('TikTok 10000 Views')
  })

  it('rejects a service mention with no price intent', () => {
    expect(isPriceQuestion('TikTok 1K Likes', FALLBACK_PRICES).entry).toBeNull()
  })

  it('rejects price intent with no real service — never invents one', () => {
    expect(isPriceQuestion('Netflix premium ki price kya hai?', FALLBACK_PRICES).entry).toBeNull()
    expect(isPriceQuestion('kitne ka hai?', FALLBACK_PRICES).entry).toBeNull()
  })

  it('rejects a near-miss service (too few tokens)', () => {
    expect(isPriceQuestion('TikTok price?', FALLBACK_PRICES).entry).toBeNull()
  })

  it('rejects empty text', () => {
    expect(isPriceQuestion('', FALLBACK_PRICES).entry).toBeNull()
  })
})
