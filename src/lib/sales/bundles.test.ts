import { describe, it, expect } from 'vitest'
import { FALLBACK_PRICES } from '../store-prices'
import { resolveBundlePrice, validateBundleItems } from './bundles'

describe('validateBundleItems', () => {
  it('accepts items that match verified services and tiers', () => {
    const result = validateBundleItems(
      [
        { service_name: 'TikTok 1000 Likes', quantity: 2, unit_price_rs: 950 },
        { service_name: 'TikTok 1000 Followers', quantity: 1, unit_price_rs: 2499 },
      ],
      FALLBACK_PRICES,
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.items).toHaveLength(2)
      expect(result.items[0]).toEqual({
        service_name: 'TikTok 1000 Likes',
        quantity: 2,
        unit_price_rs: 950,
      })
    }
  })

  it('rejects an unknown service instead of inventing a price', () => {
    const result = validateBundleItems(
      [{ service_name: 'Netflix Premium', quantity: 1, unit_price_rs: 999 }],
      FALLBACK_PRICES,
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors[0]).toContain('not a verified store service')
    }
  })

  it('rejects a unit price that is not a verified tier', () => {
    const result = validateBundleItems(
      [{ service_name: 'TikTok 1000 Likes', quantity: 1, unit_price_rs: 120 }],
      FALLBACK_PRICES,
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors[0]).toContain('verified price')
    }
  })

  it('rejects bad quantities and empty item lists', () => {
    expect(
      validateBundleItems(
        [{ service_name: 'TikTok 1000 Likes', quantity: 0, unit_price_rs: 150 }],
        FALLBACK_PRICES,
      ).ok,
    ).toBe(false)
    expect(validateBundleItems([], FALLBACK_PRICES).ok).toBe(false)
    expect(validateBundleItems('nope', FALLBACK_PRICES).ok).toBe(false)
  })

  it('normalizes the service name to the verified spelling', () => {
    const result = validateBundleItems(
      [{ service_name: '  tiktok 1000 likes ', quantity: 1, unit_price_rs: 950 }],
      FALLBACK_PRICES,
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.items[0].service_name).toBe('TikTok 1000 Likes')
  })
})

describe('resolveBundlePrice', () => {
  it('returns the admin-set bundle price, never a computed sum', () => {
    expect(
      resolveBundlePrice({
        bundle_price_rs: 999,
        items: [
          { service_name: 'TikTok 1000 Likes', quantity: 2, unit_price_rs: 150 },
        ],
      }),
    ).toBe(999)
  })
})
