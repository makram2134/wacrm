import { describe, it, expect } from 'vitest'
import { FALLBACK_PRICES } from '../store-prices'
import {
  matchServices,
  CATALOG_SEARCH_MAX_RESULTS,
} from './catalog-search'

describe('matchServices', () => {
  it('matches a natural price question to the right service', () => {
    const matches = matchServices(
      'TikTok 1000 Likes ki price kya hai?',
      FALLBACK_PRICES,
    )
    expect(matches.length).toBeGreaterThan(0)
    expect(matches[0].entry.name).toBe('TikTok 1000 Likes')
    expect(matches[0].entry.prices).toEqual([950])
  })

  it('matches scale words (1k) and ranks the exact service first', () => {
    const matches = matchServices('tiktok 1k followers', FALLBACK_PRICES)
    expect(matches[0].entry.name).toBe('TikTok 1000 Followers')
  })

  it('matches a multi-word service with a distinguishing token', () => {
    const matches = matchServices('capcut pro pc price', FALLBACK_PRICES)
    expect(matches[0].entry.name).toBe('CapCut Pro PC (Lifetime, No Update)')
  })

  it('returns at most 5 ranked matches for a broad query', () => {
    const matches = matchServices('1000 likes', FALLBACK_PRICES)
    expect(matches.length).toBeGreaterThan(0)
    expect(matches.length).toBeLessThanOrEqual(CATALOG_SEARCH_MAX_RESULTS)
    // Best score first.
    for (let i = 1; i < matches.length; i++) {
      expect(matches[i].score).toBeLessThanOrEqual(matches[i - 1].score)
    }
  })

  it('rejects greetings and normal chat', () => {
    expect(matchServices('hello', FALLBACK_PRICES)).toEqual([])
    expect(matchServices('kya haal hai bhai', FALLBACK_PRICES)).toEqual([])
    expect(matchServices('ok thanks', FALLBACK_PRICES)).toEqual([])
  })

  it('rejects a single service token (below the 2-token threshold)', () => {
    expect(matchServices('tiktok', FALLBACK_PRICES)).toEqual([])
    expect(matchServices('likes', FALLBACK_PRICES)).toEqual([])
  })

  it('rejects a bare "price" question with no service', () => {
    expect(matchServices('price kya hai', FALLBACK_PRICES)).toEqual([])
  })

  it('rejects services we do not sell', () => {
    expect(matchServices('netflix premium', FALLBACK_PRICES)).toEqual([])
    expect(matchServices('spotify premium 1 month', FALLBACK_PRICES)).toEqual([])
  })

  it('an ambiguous-but-real query lists the matching options, it never picks one', () => {
    // "CapCut Pro" hits 2 tokens on the two Android entries (the PC
    // entry's longer name drops below the coverage bar) — no single
    // entry wins, so the handler lists both tiers with prices and lets
    // the customer choose, instead of guessing one.
    const matches = matchServices('capcut pro', FALLBACK_PRICES)
    expect(matches).toHaveLength(2)
    expect(matches.every((m) => m.entry.category === 'CapCut')).toBe(true)
    expect(new Set(matches.map((m) => m.score)).size).toBe(1)
  })

  it('returns [] for empty / punctuation-only queries', () => {
    expect(matchServices('', FALLBACK_PRICES)).toEqual([])
    expect(matchServices('???', FALLBACK_PRICES)).toEqual([])
  })
})
