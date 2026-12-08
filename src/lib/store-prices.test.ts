import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  parseStorePrices,
  lookupStorePrice,
  formatPriceList,
  buildPriceListPromptSection,
  getStorePrices,
  resetStorePriceCache,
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
    { category: 'TikTok', name: 'TikTok 1000 Likes', price: 150 },
    { category: 'TikTok', name: 'TikTok 1000 Followers', price: 459 },
    {
      category: 'TikTok',
      name: 'TikTok 1000 Followers | Super Fast | Cheapest In World',
      price: 589,
    },
    { category: 'TikTok', name: 'TikTok 1000 Followers', price: 659 },
    { category: 'Instagram', name: 'Instagram 1000 Followers', price: 919 },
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
    expect(entries).toHaveLength(4)
    const likes = entries.find((e) => e.name === 'TikTok 1000 Likes')
    expect(likes).toEqual({ category: 'TikTok', name: 'TikTok 1000 Likes', prices: [150] })
    const followers = entries.find((e) => e.name === 'TikTok 1000 Followers')
    expect(followers?.prices).toEqual([459, 589, 659])
    const insta = entries.find((e) => e.name === 'Instagram 1000 Followers')
    expect(insta?.prices).toEqual([919])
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

  it('finds TikTok 1K Likes at Rs 150 (the known bad case: AI once said 120)', () => {
    const hit = lookupStorePrice(entries, 'TikTok 1K Likes ki price kya hai?')
    expect(hit?.name).toBe('TikTok 1000 Likes')
    expect(hit?.prices).toEqual([150])
  })

  it('normalises 1K/10K in the query and matches Instagram followers', () => {
    const hit = lookupStorePrice(entries, 'instagram 1k followers price')
    expect(hit?.name).toBe('Instagram 1000 Followers')
    expect(hit?.prices).toEqual([919])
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
    expect(list).toContain('TikTok: 1000 Likes Low Quality — Rs 150; 1000 Likes — Rs 150; 1000 Followers — Rs 459 / Rs 589 / Rs 659')
    expect(list).toContain('Instagram: 1000 Followers — Rs 919')
  })

  it('forbids guessing and points at the pricing page', () => {
    const section = buildPriceListPromptSection(entries)
    expect(section).toContain('1000 Likes — Rs 150')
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
    expect(first).toHaveLength(4)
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
    expect(likes?.prices).toEqual([150])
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
