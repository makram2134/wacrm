import { describe, it, expect } from 'vitest'
import { FALLBACK_PRICES } from '../store-prices'
import { diffPriceDrops } from './price-drops'

describe('diffPriceDrops', () => {
  it('reports services whose live lowest price dropped', () => {
    // Corrected price (user, 2026-12-09): TikTok 1000 Likes live lowest
    // is Rs 950, so the drop scenario is now 1000 -> 950 (a drop to
    // Rs 150 can no longer occur).
    const drops = diffPriceDrops(FALLBACK_PRICES, [
      { service_name: 'TikTok 1000 Likes', price_rs: 1000 },
      { service_name: 'Canva Pro (1 Month)', price_rs: 598 },
    ])
    expect(drops).toEqual([
      { serviceName: 'TikTok 1000 Likes', oldPriceRs: 1000, newPriceRs: 950 },
    ])
  })

  it('uses the lowest tier when a service has several prices (synthetic tiers)', () => {
    // No fallback service is multi-tier since 2026-12-11; pin the
    // lowest-tier logic with a synthetic entry.
    const tiered = [
      { category: 'TikTok', name: 'Synthetic Tiered Service', prices: [400, 600] },
    ]
    const drops = diffPriceDrops(tiered, [
      { service_name: 'Synthetic Tiered Service', price_rs: 500 },
    ])
    expect(drops).toEqual([
      { serviceName: 'Synthetic Tiered Service', oldPriceRs: 500, newPriceRs: 400 },
    ])
  })

  it('ignores unchanged, risen and snapshot-less services', () => {
    expect(
      diffPriceDrops(FALLBACK_PRICES, [
        { service_name: 'TikTok 1000 Likes', price_rs: 150 },
        { service_name: 'Canva Pro (1 Month)', price_rs: 100 },
      ]),
    ).toEqual([])
  })

  it('accepts snapshots as a map keyed by service name', () => {
    // Same corrected-price scenario as above, map form: 1000 -> 950.
    expect(
      diffPriceDrops(FALLBACK_PRICES, { 'TikTok 1000 Likes': 1000 }),
    ).toEqual([
      { serviceName: 'TikTok 1000 Likes', oldPriceRs: 1000, newPriceRs: 950 },
    ])
  })

  it('skips malformed snapshot rows', () => {
    expect(
      diffPriceDrops(FALLBACK_PRICES, [
        { service_name: 'TikTok 1000 Likes', price_rs: NaN },
        { service_name: '', price_rs: 1 },
      ] as never),
    ).toEqual([])
  })
})
