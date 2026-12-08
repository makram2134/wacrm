import { describe, it, expect } from 'vitest'
import {
  matchesOrderConfirmIntent,
  parseStatedQuantity,
} from './intent'

describe('matchesOrderConfirmIntent', () => {
  it('matches each order-confirm phrase', () => {
    expect(matchesOrderConfirmIntent('bhej do')).toBe(true)
    expect(matchesOrderConfirmIntent('Confirm karo please')).toBe(true)
    expect(matchesOrderConfirmIntent('order confirm')).toBe(true)
    expect(matchesOrderConfirmIntent('BHEJ DO bhai')).toBe(true)
  })

  it('matches the phrase inside a longer sentence', () => {
    expect(matchesOrderConfirmIntent('haan bhai, order confirm kar do')).toBe(true)
    expect(matchesOrderConfirmIntent('theek hai, bhej do ab')).toBe(true)
    // "confirm kar do" alone is not the phrase "confirm karo".
    expect(matchesOrderConfirmIntent('confirm kar do')).toBe(false)
  })

  it('does not match unrelated text', () => {
    expect(matchesOrderConfirmIntent('price kya hai?')).toBe(false)
    expect(matchesOrderConfirmIntent('bhej')).toBe(false)
    expect(matchesOrderConfirmIntent('confirm')).toBe(false)
    expect(matchesOrderConfirmIntent('')).toBe(false)
  })
})

describe('parseStatedQuantity', () => {
  it('parses explicit quantity phrasings', () => {
    expect(parseStatedQuantity('bhej do, 2 pcs')).toBe(2)
    expect(parseStatedQuantity('quantity 3 chahiye')).toBe(3)
    expect(parseStatedQuantity('x2 kar do')).toBe(2)
    expect(parseStatedQuantity('5 items bhej do')).toBe(5)
  })

  it('defaults to 1 when no quantity is stated', () => {
    expect(parseStatedQuantity('bhej do')).toBe(1)
    expect(parseStatedQuantity('order confirm')).toBe(1)
  })

  it('does not treat a bare number as a quantity', () => {
    // "1000" here is part of the service name (1000 Likes), not a count.
    expect(parseStatedQuantity('TikTok 1000 Likes bhej do')).toBe(1)
  })
})
