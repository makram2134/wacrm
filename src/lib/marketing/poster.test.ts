import { describe, it, expect } from 'vitest'
import {
  buildOfferPosterSvg,
  escapeXml,
  wrapText,
  posterDownloadName,
  POSTER_BRAND_GREEN,
} from './poster'

describe('escapeXml', () => {
  it('escapes all five XML-special characters', () => {
    expect(escapeXml(`a & b <c> "d" 'e'`)).toBe(
      'a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;',
    )
  })
})

describe('wrapText', () => {
  it('wraps on word boundaries within the limit', () => {
    expect(wrapText('TikTok 1000 Likes best price', 12)).toEqual([
      'TikTok 1000',
      'Likes best',
      'price',
    ])
  })

  it('keeps a single long word intact', () => {
    expect(wrapText('Supercalifragilistic', 5)).toEqual([
      'Supercalifragilistic',
    ])
  })
})

describe('posterDownloadName', () => {
  it('slugifies the headline', () => {
    expect(posterDownloadName('TikTok Likes Sale!')).toBe(
      'ah-vision-offer-tiktok-likes-sale.svg',
    )
  })

  it('falls back to "poster" for a headline with no slug chars', () => {
    expect(posterDownloadName('!!!')).toBe('ah-vision-offer-poster.svg')
  })
})

describe('buildOfferPosterSvg', () => {
  it('is a 1080x1080 SVG with AH Vision green branding', () => {
    const svg = buildOfferPosterSvg({ headline: 'TikTok Likes Sale' })
    expect(svg).toContain('<svg')
    expect(svg).toContain('width="1080"')
    expect(svg).toContain('height="1080"')
    expect(svg).toContain(POSTER_BRAND_GREEN)
    expect(svg).toContain('AH VISION')
    expect(svg).toContain('TikTok Likes Sale')
  })

  it('includes subline, price badge, and phone when given', () => {
    const svg = buildOfferPosterSvg({
      headline: 'Big Sale',
      subline: 'Limited time offer for all followers',
      priceText: 'Rs 150 only',
      phone: '+92 300 1234567',
    })
    expect(svg).toContain('Limited time offer for all followers')
    expect(svg).toContain('Rs 150 only')
    expect(svg).toContain('+92 300 1234567')
  })

  it('omits the price badge and phone line when not given', () => {
    const svg = buildOfferPosterSvg({ headline: 'Big Sale' })
    expect(svg).not.toContain('Rs ')
    expect(svg).toContain('AH Vision')
  })

  it('XML-escapes every input — no markup injection', () => {
    const svg = buildOfferPosterSvg({
      headline: '<script>alert(1)</script>',
      subline: 'a & b',
      priceText: 'Rs 1 < 2',
      phone: '"><img src=x>',
    })
    expect(svg).not.toContain('<script>alert(1)</script>')
    expect(svg).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(svg).toContain('a &amp; b')
    expect(svg).toContain('Rs 1 &lt; 2')
    expect(svg).toContain('&quot;&gt;&lt;img src=x&gt;')
  })

  it('wraps a long headline onto multiple lines', () => {
    const svg = buildOfferPosterSvg({
      headline: 'TikTok 1000 Likes Super Mega Sale Today Only',
    })
    expect(svg).toContain('<tspan')
    expect(svg).toContain('TikTok 1000 Likes')
  })

  it('has no external asset references beyond the SVG namespace', () => {
    const svg = buildOfferPosterSvg({
      headline: 'Sale',
      subline: 'sub',
      priceText: 'Rs 1',
      phone: '0300',
    })
    expect(svg).not.toContain('https://')
    expect(svg).not.toContain('<image')
    expect(svg).not.toContain('href="http')
    expect(svg).not.toContain('xlink:href')
  })
})
