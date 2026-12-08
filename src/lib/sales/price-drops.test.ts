import { describe, it, expect } from 'vitest'
import { FALLBACK_PRICES } from '../store-prices'
import { diffPriceDrops } from './price-drops'

describe('diffPriceDrops', () => {
  it('reports services whose live lowest price dropped', () => {
    const drops = diffPriceDrops(FALLBACK_PRICES, [
      { service_name: 'TikTok 1000 Likes', price_rs: 200 },
      { service_name: 'Canva Pro (1 Month)', price_rs: 299 },
    ])
    expect(drops).toEqual([
      { serviceName: 'TikTok 1000 Likes', oldPriceRs: 200, newPriceRs: 150 },
    ])
  })

  it('uses the lowest tier when a service has several prices', () => {
    const drops = diffPriceDrops(FALLBACK_PRICES, [
      { service_name: 'TikTok 1000 Followers', price_rs: 500 },
    ])
    expect(drops).toEqual([
      { serviceName: 'TikTok 1000 Followers', oldPriceRs: 500, newPriceRs: 459 },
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
    expect(
      diffPriceDrops(FALLBACK_PRICES, { 'TikTok 1000 Likes': 200 }),
    ).toEqual([
      { serviceName: 'TikTok 1000 Likes', oldPriceRs: 200, newPriceRs: 150 },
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
