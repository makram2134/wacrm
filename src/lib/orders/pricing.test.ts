import { describe, it, expect } from 'vitest'
import { FALLBACK_PRICES } from '../store-prices'
import {
  computeTotal,
  findVerifiedService,
  resolveOrderPricing,
} from './pricing'

describe('findVerifiedService', () => {
  it('matches a service name case-insensitively', () => {
    const entry = findVerifiedService(FALLBACK_PRICES, 'tiktok 1000 likes')
    expect(entry?.name).toBe('TikTok 1000 Likes')
    expect(entry?.prices).toEqual([150])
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
      unitPriceRs: 150,
      quantity: 2,
      totalRs: 300,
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
