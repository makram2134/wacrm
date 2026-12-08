/**
 * Competitor price watch — pure helpers (Phase 3, feature 12).
 * Offline tests: no network, no Supabase.
 */
import { describe, it, expect, vi } from 'vitest'
import {
  checkCompetitorPrice,
  compareWithStorePrice,
  extractPriceFromHtml,
  htmlToText,
  isPublicHttpUrl,
} from './competitors'

describe('htmlToText', () => {
  it('strips script/style blocks, comments and tags', () => {
    const html =
      '<html><head><style>.x{color:red}</style><script>var p = "Rs 9999"</script></head>' +
      '<body><!-- Rs 8888 --><h1>TikTok Likes</h1><p>Only Rs 150</p></body></html>'
    expect(htmlToText(html)).toBe('TikTok Likes Only Rs 150')
  })

  it('decodes common entities', () => {
    expect(htmlToText('<p>Fish &amp; Chips&nbsp;Rs 50</p>')).toBe('Fish & Chips Rs 50')
  })
})

describe('extractPriceFromHtml', () => {
  it('finds the Rs amount nearest the service name', () => {
    const html = `
      <h1>Our services</h1>
      <div><h2>TikTok 1000 Likes</h2><p>Price: Rs 150 only</p></div>
      <div><h2>Instagram 1000 Likes</h2><p>Price: Rs 789 only</p></div>
    `
    expect(extractPriceFromHtml(html, 'TikTok 1000 Likes')).toBe(150)
  })

  it('handles PKR prefix, trailing Rs, commas and decimals', () => {
    expect(
      extractPriceFromHtml('<p>TikTok 1000 Followers — PKR 1,500</p>', 'TikTok 1000 Followers'),
    ).toBe(1500)
    expect(
      extractPriceFromHtml('<p>TikTok 1000 Followers — 459 Rs</p>', 'TikTok 1000 Followers'),
    ).toBe(459)
    expect(
      extractPriceFromHtml('<p>TikTok 1000 Likes — Rs 150.50</p>', 'TikTok 1000 Likes'),
    ).toBe(150.5)
    expect(
      extractPriceFromHtml('<p>TikTok 1000 Likes — Rs 150/-</p>', 'TikTok 1000 Likes'),
    ).toBe(150)
  })

  it('ignores bare numbers with no currency marker', () => {
    const html = '<p>TikTok 1000 Likes — 5000 happy customers, 4.9 rating</p>'
    expect(extractPriceFromHtml(html, 'TikTok 1000 Likes')).toBeNull()
  })

  it('returns null when the service name never appears', () => {
    const html = '<p>Cheap SMM panel — Rs 99 for everything!</p>'
    expect(extractPriceFromHtml(html, 'TikTok 1000 Likes')).toBeNull()
  })

  it('returns null when there is no price at all', () => {
    expect(extractPriceFromHtml('<p>TikTok 1000 Likes — contact us</p>', 'TikTok 1000 Likes')).toBeNull()
  })

  it('returns null for empty inputs', () => {
    expect(extractPriceFromHtml('', 'TikTok 1000 Likes')).toBeNull()
    expect(extractPriceFromHtml('<p>Rs 150</p>', '')).toBeNull()
  })

  it('matches 1K to 1000 in the service name', () => {
    const html = '<p>TikTok 1K Likes package — Rs 150</p>'
    expect(extractPriceFromHtml(html, 'TikTok 1000 Likes')).toBe(150)
  })
})

describe('compareWithStorePrice', () => {
  it('marks a cheaper competitor and reports the difference', () => {
    expect(compareWithStorePrice(120, 150)).toEqual({
      diffRs: -30,
      pct: -20,
      competitorCheaper: true,
    })
  })

  it('marks a pricier competitor', () => {
    expect(compareWithStorePrice(200, 150)).toEqual({
      diffRs: 50,
      pct: 33.3,
      competitorCheaper: false,
    })
  })

  it('is neutral on equal prices and on an invalid store price', () => {
    expect(compareWithStorePrice(150, 150)).toEqual({ diffRs: 0, pct: 0, competitorCheaper: false })
    expect(compareWithStorePrice(150, 0)).toEqual({ diffRs: 0, pct: 0, competitorCheaper: false })
  })
})

describe('isPublicHttpUrl', () => {
  it('accepts http/https and rejects the rest', () => {
    expect(isPublicHttpUrl('https://example.com/pricing')).toBe(true)
    expect(isPublicHttpUrl('http://example.com')).toBe(true)
    expect(isPublicHttpUrl('ftp://example.com')).toBe(false)
    expect(isPublicHttpUrl('javascript:alert(1)')).toBe(false)
    expect(isPublicHttpUrl('not a url')).toBe(false)
    expect(isPublicHttpUrl(null)).toBe(false)
  })
})

describe('checkCompetitorPrice', () => {
  it('fetches with a browser User-Agent and extracts the price', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response('<p>TikTok 1000 Likes — Rs 120</p>', { status: 200 }),
    )
    const result = await checkCompetitorPrice(
      'https://competitor.example/pricing',
      'TikTok 1000 Likes',
      fetchImpl as unknown as typeof fetch,
    )
    expect(result.priceRs).toBe(120)
    expect(result.sourceUrl).toBe('https://competitor.example/pricing')
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://competitor.example/pricing',
      expect.objectContaining({
        headers: expect.objectContaining({
          'User-Agent': expect.stringContaining('Mozilla/5.0'),
        }),
      }),
    )
  })

  it('returns null with a note when the page has no attributable price', async () => {
    const fetchImpl = vi.fn(async () => new Response('<p>Hello world</p>', { status: 200 }))
    const result = await checkCompetitorPrice(
      'https://competitor.example/pricing',
      'TikTok 1000 Likes',
      fetchImpl as unknown as typeof fetch,
    )
    expect(result.priceRs).toBeNull()
    expect(result.note).toMatch(/No Rs\/PKR price found/)
  })

  it('throws on an HTTP error so the route can report a 502', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 404 }))
    await expect(
      checkCompetitorPrice(
        'https://competitor.example/pricing',
        'TikTok 1000 Likes',
        fetchImpl as unknown as typeof fetch,
      ),
    ).rejects.toThrow('HTTP 404')
  })
})
