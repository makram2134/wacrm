import { describe, it, expect } from 'vitest'
import {
  applyFlatDiscount,
  applyPercentDiscount,
  computeDiscountedTotal,
} from './discounts'

describe('applyPercentDiscount', () => {
  it('takes a percent off the total', () => {
    expect(applyPercentDiscount(1000, 10)).toBe(900)
    expect(applyPercentDiscount(150, 5)).toBe(142.5)
  })

  it('clamps the percent to 0–100 and never goes below 0', () => {
    expect(applyPercentDiscount(100, 150)).toBe(0)
    expect(applyPercentDiscount(100, -20)).toBe(100)
  })
})

describe('applyFlatDiscount', () => {
  it('subtracts a flat amount, floored at 0', () => {
    expect(applyFlatDiscount(500, 200)).toBe(300)
    expect(applyFlatDiscount(100, 500)).toBe(0)
  })

  it('ignores a non-positive flat discount', () => {
    expect(applyFlatDiscount(500, 0)).toBe(500)
    expect(applyFlatDiscount(500, -50)).toBe(500)
  })
})

describe('computeDiscountedTotal', () => {
  it('returns the subtotal unchanged with no discounts', () => {
    expect(computeDiscountedTotal({ subtotal: 1500 })).toEqual({
      totalRs: 1500,
      discountRs: 0,
      reasons: [],
    })
  })

  it('applies a percent promo', () => {
    const result = computeDiscountedTotal({
      subtotal: 1000,
      promo: { type: 'percent', value: 10 },
    })
    expect(result.totalRs).toBe(900)
    expect(result.discountRs).toBe(100)
    expect(result.reasons).toHaveLength(1)
  })

  it('applies a flat promo capped at the subtotal', () => {
    const result = computeDiscountedTotal({
      subtotal: 150,
      promo: { type: 'flat', value: 500 },
    })
    expect(result).toEqual({ totalRs: 0, discountRs: 150, reasons: ['Promo flat: -Rs 150'] })
  })

  it('caps a promo percent at 100', () => {
    const result = computeDiscountedTotal({
      subtotal: 400,
      promo: { type: 'percent', value: 200 },
    })
    expect(result.totalRs).toBe(0)
    expect(result.discountRs).toBe(400)
  })

  it('stacks loyalty, referral and negotiated percents on the remainder', () => {
    const result = computeDiscountedTotal({
      subtotal: 1000,
      loyaltyPct: 5,
      referralPct: 5,
      negotiatedPct: 10,
    })
    // 1000 -> 950 -> 902.5 -> 812.25
    expect(result.totalRs).toBe(812.25)
    expect(result.discountRs).toBe(187.75)
    expect(result.reasons).toHaveLength(3)
  })

  it('applies the promo before the percent discounts', () => {
    const result = computeDiscountedTotal({
      subtotal: 1000,
      promo: { type: 'flat', value: 100 },
      loyaltyPct: 10,
    })
    // (1000 - 100) * 0.9 = 810
    expect(result.totalRs).toBe(810)
    expect(result.discountRs).toBe(190)
  })

  it('never goes below 0', () => {
    const result = computeDiscountedTotal({
      subtotal: 100,
      promo: { type: 'percent', value: 100 },
      loyaltyPct: 50,
    })
    expect(result.totalRs).toBe(0)
    expect(result.discountRs).toBe(100)
  })

  it('treats a zero subtotal as no discount', () => {
    expect(computeDiscountedTotal({ subtotal: 0, loyaltyPct: 5 })).toEqual({
      totalRs: 0,
      discountRs: 0,
      reasons: [],
    })
  })
})
