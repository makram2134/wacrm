import { describe, it, expect } from 'vitest'
import { FALLBACK_PRICES } from '../store-prices'
import { relatedCombos } from './combos'

function entry(name: string) {
  const found = FALLBACK_PRICES.find((e) => e.name === name)
  if (!found) throw new Error(`no fallback entry: ${name}`)
  return found
}

describe('relatedCombos', () => {
  it('suggests same-platform services for TikTok Likes', () => {
    const combos = relatedCombos(entry('TikTok 1000 Likes'), FALLBACK_PRICES)
    expect(combos).toHaveLength(2)
    const names = combos.map((c) => c.entry.name)
    expect(names).toContain('TikTok 1000 Views')
    expect(names).toContain('TikTok 1000 Followers')
    expect(combos.every((c) => c.entry.category === 'TikTok')).toBe(true)
  })

  it('returns the lowest verified price for each combo', () => {
    const combos = relatedCombos(entry('TikTok 1000 Likes'), FALLBACK_PRICES)
    const followers = combos.find((c) => c.entry.name === 'TikTok 1000 Followers')
    expect(followers?.lowestPriceRs).toBe(459)
  })

  it('pairs CapCut with Canva across categories', () => {
    const combos = relatedCombos(
      entry('CapCut Pro Android (Monthly)'),
      FALLBACK_PRICES,
    )
    expect(combos.map((c) => c.entry.category)).toContain('Canva')
  })

  it('never returns the chosen service itself', () => {
    for (const e of FALLBACK_PRICES) {
      const combos = relatedCombos(e, FALLBACK_PRICES)
      expect(combos.map((c) => c.entry.name)).not.toContain(e.name)
      expect(combos.length).toBeLessThanOrEqual(2)
    }
  })

  it('returns [] when nothing is related', () => {
    const lonely = { category: 'Netflix', name: 'Netflix Premium', prices: [999] }
    expect(relatedCombos(lonely, [lonely])).toEqual([])
  })
})
