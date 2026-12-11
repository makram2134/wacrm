import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  parseStorePrices,
  lookupStorePrice,
  formatPriceList,
  buildPriceListPromptSection,
  getStorePrices,
  resetStorePriceCache,
  baseServiceName,
  FALLBACK_PRICES,
  STORE_PRICES_TTL_MS,
  PRICING_PAGE_URL,
} from './store-prices'

/** Shape of https://ah-vision-store.vercel.app/data/seed-services.json. */
const FIXTURE = {
  services: [
    {
      category: 'TikTok',
      name: 'TikTok 1000 Likes Low Quality | Cheapest In All Market',
      price: 150,
      lifetimeWarranty: false,
      description: 'TikTok 1000 likes low quality - cheapest in market',
    },
    // Plain TikTok 1000 Likes — Rs 950 per the user's own correction
    // (2026-12-09 ~13:42 PKT): 1000 Likes ARE Rs 950; the Rs 150 in
    // the store file was a mistake.
    { category: 'TikTok', name: 'TikTok 1000 Likes', price: 950 },
    // Guarantee tier of the same service (lifetimeWarranty flag from
    // the seed) — must stay a separate entry, priced Rs 950.
    {
      category: 'TikTok',
      name: 'TikTok 1000 Likes',
      price: 950,
      lifetimeWarranty: true,
    },
    // A different service that also costs Rs 950 — the price Worker B
    // wrongly thought the AI had misattributed on 2026-12-09. The
    // user's correction settled it: plain TikTok 1000 Likes are
    // Rs 950 too, so Rs 950 is NOT exclusive to USA Real.
    {
      category: 'TikTok',
      name: 'USA Real 1k Likes',
      price: 950,
      lifetimeWarranty: true,
    },
    // Synthetic tier prices: this fixture exercises multi-tier
    // dedupe only; it is NOT the current price list (see the
    // FALLBACK_PRICES exact-table pin below).
    { category: 'TikTok', name: 'TikTok 1000 Followers', price: 2000 },
    {
      category: 'TikTok',
      name: 'TikTok 1000 Followers | Super Fast | Cheapest In World',
      price: 2200,
    },
    { category: 'TikTok', name: 'TikTok 1000 Followers', price: 2499 },
    { category: 'Instagram', name: 'Instagram 1000 Followers', price: 1499 },
    // Malformed rows — must be skipped, never crash parsing.
    { category: 'Bad', name: 'No price', price: 'free' },
    { category: 'Bad', name: '', price: 100 },
    { category: 'Bad', price: 100 },
    null,
  ],
}

describe('parseStorePrices', () => {
  it('dedupes same service across tiers and strips marketing suffixes', () => {
    const entries = parseStorePrices(FIXTURE)
    // "1000 Likes Low Quality" is a genuinely different service from
    // "1000 Likes" — both stay; only same-name tiers collapse.
    expect(entries).toHaveLength(6)
    const likes = entries.find((e) => e.name === 'TikTok 1000 Likes')
    expect(likes).toEqual({ category: 'TikTok', name: 'TikTok 1000 Likes', prices: [950] })
    const followers = entries.find((e) => e.name === 'TikTok 1000 Followers')
    expect(followers?.prices).toEqual([2000, 2200, 2499])
    const insta = entries.find((e) => e.name === 'Instagram 1000 Followers')
    expect(insta?.prices).toEqual([1499])
  })

  it('keeps the lifetime-guarantee tier separate from the plain tier', () => {
    const entries = parseStorePrices(FIXTURE)
    const guaranteed = entries.find(
      (e) => e.name === 'TikTok 1000 Likes (Lifetime Guarantee)',
    )
    expect(guaranteed?.prices).toEqual([950])
    // Rs 950 is the price of plain TikTok 1000 Likes (both tiers) AND
    // of USA Real 1k Likes — the user's 2026-12-09 correction. The
    // tiers stay separate entries; only the price changed.
    const usaReal = entries.find(
      (e) => e.name === 'USA Real 1k Likes (Lifetime Guarantee)',
    )
    expect(usaReal?.prices).toEqual([950])
    // LOW QUALITY SCOPING: 'TikTok 1000 Likes Low Quality' (Rs 150)
    // is a genuinely different service ("Low Quality", cheapest in
    // market) — its price is NOT changed and it is NOT covered by
    // this assertion. Only entries whose base name is exactly
    // 'TikTok 1000 Likes' (plain + guarantee tier) must be Rs 950.
    for (const e of entries) {
      if (baseServiceName(e.name) === 'TikTok 1000 Likes') {
        expect(e.prices).toEqual([950])
      }
    }
  })

  it('returns [] for malformed payloads', () => {
    expect(parseStorePrices(null)).toEqual([])
    expect(parseStorePrices({})).toEqual([])
    expect(parseStorePrices({ services: 'nope' })).toEqual([])
    expect(parseStorePrices({ services: [] })).toEqual([])
  })
})

describe('lookupStorePrice', () => {
  const entries = parseStorePrices(FIXTURE)

  it('finds TikTok 1K Likes at Rs 950 (user correction 2026-12-09; the AI once said 120)', () => {
    const hit = lookupStorePrice(entries, 'TikTok 1K Likes ki price kya hai?')
    expect(hit?.name).toBe('TikTok 1000 Likes')
    expect(hit?.prices).toEqual([950])
  })

  it('resolves a guarantee-phrased query to the Rs 950 guarantee tier — the exact 2026-12-09 case', () => {
    // 2026-12-09: customer said "guarantee wale chahiye" and the AI
    // answered Rs 950. Worker B first called that invented; the user
    // corrected it himself ~13:42 PKT the same day — TikTok 1000
    // Likes ARE Rs 950, so the AI's quote was right. This test now
    // proves the grounding agrees with the AI.
    const hit = lookupStorePrice(entries, 'guarantee wale TikTok likes chahiye')
    expect(hit?.name).toBe('TikTok 1000 Likes (Lifetime Guarantee)')
    expect(hit?.prices).toEqual([950])
  })

  it('resolves USA Real 1k Likes to Rs 950 as its own service', () => {
    const hit = lookupStorePrice(entries, 'USA Real 1k Likes price?')
    expect(hit?.name).toBe('USA Real 1k Likes (Lifetime Guarantee)')
    expect(hit?.prices).toEqual([950])
  })

  it('normalises 1K/10K in the query and matches Instagram followers', () => {
    const hit = lookupStorePrice(entries, 'instagram 1k followers price')
    expect(hit?.name).toBe('Instagram 1000 Followers')
    expect(hit?.prices).toEqual([1499])
  })

  it('returns null for an unknown service instead of a guessed price', () => {
    expect(lookupStorePrice(entries, 'Netflix premium subscription')).toBeNull()
    expect(lookupStorePrice(entries, '')).toBeNull()
    expect(lookupStorePrice(entries, 'likes')).toBeNull()
  })
})

describe('formatPriceList / buildPriceListPromptSection', () => {
  const entries = parseStorePrices(FIXTURE)

  it('renders a compact per-category list with all tiers', () => {
    const list = formatPriceList(entries)
    expect(list).toContain('TikTok: 1000 Likes Low Quality — Rs 150; 1000 Likes — Rs 950; 1000 Likes (Lifetime Guarantee) — Rs 950; USA Real 1k Likes (Lifetime Guarantee) — Rs 950; 1000 Followers — Rs 2000 / Rs 2200 / Rs 2499')
    expect(list).toContain('Instagram: 1000 Followers — Rs 1499')
  })

  it('forbids guessing and points at the pricing page', () => {
    const section = buildPriceListPromptSection(entries)
    expect(section).toContain('1000 Likes — Rs 950')
    expect(section).toContain('Quote ONLY prices from this list')
    expect(section).toContain('do NOT guess')
    expect(section).toContain(PRICING_PAGE_URL)
  })
})

describe('getStorePrices', () => {
  beforeEach(() => {
    resetStorePriceCache()
    vi.unstubAllGlobals()
  })

  it('fetches the live list once and serves the cache within the TTL', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => FIXTURE,
    })
    const first = await getStorePrices(fetchMock as unknown as typeof fetch, 0)
    expect(first).toHaveLength(6)
    const second = await getStorePrices(fetchMock as unknown as typeof fetch, STORE_PRICES_TTL_MS - 1)
    expect(second).toBe(first)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    // Past the TTL it refetches.
    await getStorePrices(fetchMock as unknown as typeof fetch, STORE_PRICES_TTL_MS + 1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('falls back to the verified baked-in list when the fetch fails', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('store down'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const entries = await getStorePrices(fetchMock as unknown as typeof fetch, 0)
    expect(entries).toBe(FALLBACK_PRICES)
    const likes = entries.find((e) => e.name === 'TikTok 1000 Likes')
    expect(likes?.prices).toEqual([950])
    warn.mockRestore()
  })

  it('falls back when the payload has no usable services', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ services: [] }),
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const entries = await getStorePrices(fetchMock as unknown as typeof fetch, 0)
    expect(entries).toBe(FALLBACK_PRICES)
    warn.mockRestore()
  })
})

describe('Rs 950 attaches to TikTok 1000 Likes (user correction 2026-12-09)', () => {
  // On 2026-12-09 12:29 PKT the AI told a customer "Guarantee wale
  // 1,000 Likes Rs 950". Worker B first called that invented, but the
  // user corrected it himself ~13:42 PKT the same day: TikTok 1000
  // Likes ARE Rs 950 — the Rs 150 in the store file got there by
  // mistake — so the AI's quote was CORRECT, and so was its
  // Rs 142,500 for 150k likes. These tests pin the corrected
  // grounding data so the prompt the model sees supports the
  // 950-for-1000-Likes mapping — from EITHER price source (live seed
  // via parseStorePrices, or the baked-in fallback).
  // They prove the DATA is unambiguous; no unit test can stop a model
  // hallucinating against explicit data, but with both TikTok 1000
  // Likes tiers priced at Rs 950 in the list, a 950 quote now matches
  // the only list the model is allowed to quote from.
  //
  // LOW QUALITY SCOPING: 'TikTok 1000 Likes Low Quality' (Rs 150)
  // is a genuinely different service ("Low Quality", cheapest in
  // market) — no evidence its price is wrong, so it stays Rs 150.
  // The "no Rs 150" assertions below are therefore scoped to entries
  // whose baseServiceName is exactly 'TikTok 1000 Likes' (plain +
  // guarantee tier), excluding 'Low Quality' and 'USA Real' segments.

  it('fallback prompt section: 1000 Likes lines carry Rs 950', () => {
    const section = buildPriceListPromptSection(FALLBACK_PRICES)
    expect(section).toContain('1000 Likes — Rs 950')
    expect(section).toContain('1000 Likes (Lifetime Guarantee) — Rs 950')
    expect(section).toContain('USA Real 1k Likes (Lifetime Guarantee) — Rs 950')
    // One category renders as one line with ';'-separated services,
    // so check per service segment on the TikTok line only (other
    // platforms have their own 1000 Likes at different prices).
    // Every TikTok segment whose base name is exactly
    // 'TikTok 1000 Likes' must be Rs 950 — and must NOT carry Rs 150.
    // (The 'Low Quality' segment is a different service and is
    // deliberately excluded here.)
    const tiktokLine =
      section.split('\n').find((l) => l.startsWith('TikTok:')) ?? ''
    for (const segment of tiktokLine.split(';')) {
      if (
        segment.includes('1000 Likes') &&
        !segment.includes('Low Quality') &&
        !segment.includes('USA Real')
      ) {
        expect(segment).toContain('950')
        expect(segment).not.toContain('150')
      }
    }
    // Rs 950 occurs exactly 3 times in the whole section: plain
    // 1000 Likes, 1000 Likes (Lifetime Guarantee), and USA Real.
    const occurrences = section.split('950').length - 1
    expect(occurrences).toBe(3)
  })

  it('live-parsed prompt section: same grounding, from the seed shape', () => {
    const section = buildPriceListPromptSection(parseStorePrices(FIXTURE))
    expect(section).toContain('1000 Likes — Rs 950')
    expect(section).toContain('1000 Likes (Lifetime Guarantee) — Rs 950')
    expect(section).toContain('USA Real 1k Likes (Lifetime Guarantee) — Rs 950')
    const tiktokLine =
      section.split('\n').find((l) => l.startsWith('TikTok:')) ?? ''
    for (const segment of tiktokLine.split(';')) {
      if (
        segment.includes('1000 Likes') &&
        !segment.includes('Low Quality') &&
        !segment.includes('USA Real')
      ) {
        expect(segment).toContain('950')
        expect(segment).not.toContain('150')
      }
    }
    // Live-parsed list also has 3 Rs 950 occurrences (plain +
    // guarantee + USA Real).
    const occurrences = section.split('950').length - 1
    expect(occurrences).toBe(3)
  })

  it('no entry whose base name is exactly TikTok 1000 Likes carries Rs 150 (live-parsed AND fallback)', () => {
    for (const entries of [parseStorePrices(FIXTURE), FALLBACK_PRICES]) {
      for (const e of entries) {
        if (baseServiceName(e.name) === 'TikTok 1000 Likes') {
          expect(e.prices).not.toContain(150)
          expect(e.prices).toEqual([950])
        }
      }
    }
  })

  it('fallback lookup: "guarantee wale likes" resolves to Rs 950', () => {
    const hit = lookupStorePrice(FALLBACK_PRICES, 'guarantee wale TikTok likes chahiye')
    expect(hit?.name).toBe('TikTok 1000 Likes (Lifetime Guarantee)')
    expect(hit?.prices).toEqual([950])
  })
})

describe('FALLBACK_PRICES exact table (owner-approved 2026-12-11)', () => {
  // Pins the whole table — names, prices AND order. Order matters:
  // TikTok Comments/Shares/Saves sit after the Instagram block so
  // the inbound menu's slice(0, 8) is not all-TikTok. TikTok 10000
  // Views Rs 600 is derived (10 x Rs 60/1k), flagged in
  // store-prices.ts. Any price change must update this pin in the
  // same commit — that is the point.
  it('matches the approved table exactly, in order', () => {
    expect(FALLBACK_PRICES).toEqual([
      { category: 'TikTok', name: 'TikTok 1000 Views', prices: [60] },
      { category: 'TikTok', name: 'TikTok 10000 Views', prices: [600] },
      { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [950] },
      { category: 'TikTok', name: 'TikTok 1000 Likes (Lifetime Guarantee)', prices: [950] },
      { category: 'TikTok', name: 'USA Real 1k Likes (Lifetime Guarantee)', prices: [950] },
      { category: 'TikTok', name: 'TikTok 1000 Followers', prices: [2499] },
      { category: 'Instagram', name: 'Instagram 1000 Followers', prices: [1499] },
      { category: 'Instagram', name: 'Instagram 1000 Likes', prices: [499] },
      { category: 'Instagram', name: 'Instagram 1000 Views', prices: [70] },
      { category: 'TikTok', name: 'TikTok 1000 Comments', prices: [1699] },
      { category: 'TikTok', name: 'TikTok 1000 Shares', prices: [250] },
      { category: 'TikTok', name: 'TikTok 1000 Saves', prices: [350] },
      { category: 'Facebook', name: 'Facebook 1000 Followers Page', prices: [6518] },
      { category: 'YouTube', name: 'YouTube 1000 Subscribers', prices: [3918] },
      { category: 'YouTube', name: 'YouTube 1000 Likes', prices: [1058] },
      { category: 'YouTube', name: 'YouTube 4000 Watch Time', prices: [15618] },
      { category: 'CapCut', name: 'CapCut Pro PC (Lifetime, No Update)', prices: [13400] },
      { category: 'CapCut', name: 'CapCut Pro Android (Monthly)', prices: [3000] },
      { category: 'CapCut', name: 'CapCut Pro Android (Yearly)', prices: [9000] },
      { category: 'Canva', name: 'Canva Pro (1 Month)', prices: [598] },
      { category: 'Canva', name: 'Canva Pro (1 Year)', prices: [3000] },
    ])
  })

  it('has no price for YouTube Views / Facebook Likes / Facebook Views / Low Quality', () => {
    const names = FALLBACK_PRICES.map((e) => e.name)
    expect(names).not.toContain('YouTube 1000 Views')
    expect(names).not.toContain('Facebook 1000 Likes')
    expect(names).not.toContain('Facebook 1000 Views')
    // Low Quality Rs 150 lives only in keyword-fallback.ts.
    expect(names.some((n) => n.includes('Low Quality'))).toBe(false)
    expect(FALLBACK_PRICES.flatMap((e) => e.prices)).not.toContain(150)
  })

  it('inbound-menu slice(0, 8) is not all-TikTok, but grouping still renders new TikTok rows under TikTok', () => {
    const first8 = FALLBACK_PRICES.slice(0, 8)
    expect(first8.some((e) => e.category !== 'TikTok')).toBe(true)
    const list = formatPriceList(FALLBACK_PRICES)
    const tiktokLine = list.split('\n').find((l) => l.startsWith('TikTok:')) ?? ''
    expect(tiktokLine).toContain('1000 Comments — Rs 1699')
    expect(tiktokLine).toContain('1000 Shares — Rs 250')
    expect(tiktokLine).toContain('1000 Saves — Rs 350')
    expect(list).toContain(
      'Instagram: 1000 Followers — Rs 1499; 1000 Likes — Rs 499; 1000 Views — Rs 70',
    )
  })
})
