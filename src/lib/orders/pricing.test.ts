import { describe, it, expect } from 'vitest'
import { FALLBACK_PRICES } from '../store-prices'
import {
  computeTotal,
  findVerifiedService,
  resolveDiscountedPricing,
  resolveOrderPricing,
} from './pricing'

describe('findVerifiedService', () => {
  it('matches a service name case-insensitively', () => {
    const entry = findVerifiedService(FALLBACK_PRICES, 'tiktok 1000 likes')
    expect(entry?.name).toBe('TikTok 1000 Likes')
    expect(entry?.prices).toEqual([950])
  })

  it('returns null for an unknown service', () => {
    expect(findVerifiedService(FALLBACK_PRICES, 'Netflix Premium')).toBeNull()
    expect(findVerifiedService(FALLBACK_PRICES, '')).toBeNull()
  })
})

describe('computeTotal', () => {
  it('multiplies unit price by quantity', () => {
    expect(computeTotal(150, 3)).toBe(450)
    expect(computeTotal(459, 1)).toBe(459)
  })
})

describe('resolveOrderPricing', () => {
  it('resolves a single-tier service and computes the total', () => {
    expect(
      resolveOrderPricing(FALLBACK_PRICES, {
        service_name: 'TikTok 1000 Likes',
        quantity: 2,
      }),
    ).toEqual({
      serviceName: 'TikTok 1000 Likes',
      serviceCategory: 'TikTok',
      unitPriceRs: 950,
      quantity: 2,
      totalRs: 1900,
    })
  })

  it('defaults quantity to 1', () => {
    const resolved = resolveOrderPricing(FALLBACK_PRICES, {
      service_name: 'Canva Pro (1 Month)',
    })
    expect(resolved).toMatchObject({ quantity: 1, totalRs: 299 })
  })

  it('accepts an explicit verified tier price', () => {
    const resolved = resolveOrderPricing(FALLBACK_PRICES, {
      service_name: 'TikTok 1000 Followers',
      quantity: 1,
      unit_price_rs: 589,
    })
    expect(resolved).toMatchObject({ unitPriceRs: 589, totalRs: 589 })
  })

  it('rejects a unit price that is not a verified tier', () => {
    expect(
      resolveOrderPricing(FALLBACK_PRICES, {
        service_name: 'TikTok 1000 Likes',
        unit_price_rs: 120,
      }),
    ).toEqual({ error: 'invalid_unit_price' })
  })

  it('requires an explicit tier when the service has several prices', () => {
    expect(
      resolveOrderPricing(FALLBACK_PRICES, {
        service_name: 'TikTok 1000 Followers',
      }),
    ).toEqual({ error: 'unit_price_required' })
  })

  it('rejects an unknown service instead of inventing a price', () => {
    expect(
      resolveOrderPricing(FALLBACK_PRICES, {
        service_name: 'Netflix Premium',
        unit_price_rs: 999,
      }),
    ).toEqual({ error: 'unknown_service' })
  })

  it('rejects non-integer, zero and huge quantities', () => {
    for (const quantity of [0, -1, 1.5, 1000]) {
      expect(
        resolveOrderPricing(FALLBACK_PRICES, {
          service_name: 'TikTok 1000 Likes',
          quantity,
        }),
      ).toEqual({ error: 'invalid_quantity' })
    }
  })
})

describe('resolveDiscountedPricing', () => {
  it('resolves verified pricing first, then applies discounts', () => {
    const resolved = resolveDiscountedPricing(
      FALLBACK_PRICES,
      { service_name: 'TikTok 1000 Likes', quantity: 2 },
      { promo: { type: 'percent', value: 10 }, loyaltyPct: 5 },
    )
    // 1900 -> 1710 (promo) -> 1624.5 (loyalty)
    expect(resolved).toMatchObject({
      serviceName: 'TikTok 1000 Likes',
      totalRs: 1900,
      discountRs: 275.5,
      totalAfterDiscountRs: 1624.5,
    })
    if (!('error' in resolved)) {
      expect(resolved.discountReason).toContain('Promo')
      expect(resolved.discountReason).toContain('Loyalty')
    }
  })

  it('returns no discount when none is given', () => {
    const resolved = resolveDiscountedPricing(FALLBACK_PRICES, {
      service_name: 'Canva Pro (1 Month)',
    })
    expect(resolved).toMatchObject({
      totalRs: 299,
      discountRs: 0,
      discountReason: null,
      totalAfterDiscountRs: 299,
    })
  })

  it('still rejects an unknown service before any discount math', () => {
    expect(
      resolveDiscountedPricing(
        FALLBACK_PRICES,
        { service_name: 'Netflix Premium' },
        { promo: { type: 'percent', value: 50 } },
      ),
    ).toEqual({ error: 'unknown_service' })
  })
})
