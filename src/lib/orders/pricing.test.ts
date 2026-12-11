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
    expect(computeTotal(2499, 1)).toBe(2499)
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
    expect(resolved).toMatchObject({ quantity: 1, totalRs: 598 })
  })

  it('accepts an explicit verified tier price (synthetic tiers)', () => {
    // TikTok 1000 Followers collapsed to a single Rs 2499 tier on
    // 2026-12-11, so multi-tier logic is pinned synthetically.
    const tiered = [
      { category: 'TikTok', name: 'Synthetic Tiered Service', prices: [400, 600] },
    ]
    const resolved = resolveOrderPricing(tiered, {
      service_name: 'Synthetic Tiered Service',
      quantity: 1,
      unit_price_rs: 600,
    })
    expect(resolved).toMatchObject({ unitPriceRs: 600, totalRs: 600 })
  })

  it('resolves TikTok 1000 Followers at its single Rs 2499 tier', () => {
    const resolved = resolveOrderPricing(FALLBACK_PRICES, {
      service_name: 'TikTok 1000 Followers',
    })
    expect(resolved).toMatchObject({ unitPriceRs: 2499, totalRs: 2499 })
  })

  it('rejects a unit price that is not a verified tier', () => {
    expect(
      resolveOrderPricing(FALLBACK_PRICES, {
        service_name: 'TikTok 1000 Likes',
        unit_price_rs: 120,
      }),
    ).toEqual({ error: 'invalid_unit_price' })
  })

  it('requires an explicit tier when the service has several prices (synthetic tiers)', () => {
    const tiered = [
      { category: 'TikTok', name: 'Synthetic Tiered Service', prices: [400, 600] },
    ]
    expect(
      resolveOrderPricing(tiered, {
        service_name: 'Synthetic Tiered Service',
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
      totalRs: 598,
      discountRs: 0,
      discountReason: null,
      totalAfterDiscountRs: 598,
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
