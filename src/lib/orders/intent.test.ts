import { describe, it, expect } from 'vitest'
import {
  matchesOrderConfirmIntent,
  parseStatedQuantity,
  parseNegotiatedDiscountPct,
  parsePromoCode,
  parseReferralCode,
  parseSalesOrderDetails,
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

describe('parseNegotiatedDiscountPct (Phase 1)', () => {
  it('parses agreed discount phrasings', () => {
    expect(parseNegotiatedDiscountPct('10% discount theek hai')).toBe(10)
    expect(parseNegotiatedDiscountPct('10 percent off kar do')).toBe(10)
    expect(parseNegotiatedDiscountPct('discount 15% de do')).toBe(15)
    expect(parseNegotiatedDiscountPct('5% less kar do')).toBe(5)
  })

  it('returns null when no discount is stated', () => {
    expect(parseNegotiatedDiscountPct('bhej do')).toBeNull()
    expect(parseNegotiatedDiscountPct('price kya hai?')).toBeNull()
    // A bare percent with no discount word is not an agreed discount.
    expect(parseNegotiatedDiscountPct('100% genuine likes')).toBeNull()
  })

  it('clamps to 0..100', () => {
    expect(parseNegotiatedDiscountPct('150% off')).toBe(100)
  })
})

describe('parsePromoCode (Phase 1)', () => {
  it('parses promo / coupon / discount-code tokens', () => {
    expect(parsePromoCode('promo code AH10')).toBe('AH10')
    expect(parsePromoCode('use coupon SAVE20')).toBe('SAVE20')
    expect(parsePromoCode('my discount code is WELCOME10')).toBe('WELCOME10')
    expect(parsePromoCode('code: NEW50')).toBe('NEW50')
    expect(parsePromoCode('AH10 promo code')).toBe('AH10')
  })

  it('returns null without a code token near the keyword', () => {
    expect(parsePromoCode('bhej do')).toBeNull()
    expect(parsePromoCode('promo code nahi hai')).toBeNull()
    expect(parsePromoCode('refer a friend')).toBeNull()
    // Lowercase is not a code token.
    expect(parsePromoCode('promo code save20')).toBeNull()
    // An unrelated uppercase word after "code" is not a code.
    expect(parsePromoCode('code nahi hai, TIKTOK likes chahiye')).toBeNull()
  })
})

describe('parseReferralCode (Phase 1)', () => {
  it('parses referral-code tokens', () => {
    expect(parseReferralCode('referral code REF123')).toBe('REF123')
    expect(parseReferralCode('my refer code is ALI50')).toBe('ALI50')
    expect(parseReferralCode('refer ALI50')).toBe('ALI50')
  })

  it('returns null without a token', () => {
    expect(parseReferralCode('refer a friend')).toBeNull()
    expect(parseReferralCode('bhej do')).toBeNull()
    expect(parseReferralCode('referral code nahi hai')).toBeNull()
  })
})

describe('parseSalesOrderDetails (Phase 1)', () => {
  it('parses all three fields from one message', () => {
    expect(
      parseSalesOrderDetails(
        'bhej do, 10% discount, promo code AH10, referral code REF123',
      ),
    ).toEqual({ negotiatedPct: 10, promoCode: 'AH10', referralCode: 'REF123' })
  })

  it('returns all nulls for a plain confirm', () => {
    expect(parseSalesOrderDetails('bhej do')).toEqual({
      negotiatedPct: null,
      promoCode: null,
      referralCode: null,
    })
  })
})
