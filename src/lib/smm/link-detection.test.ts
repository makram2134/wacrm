import { describe, it, expect } from 'vitest'
import {
  classifyServiceLink,
  detectServiceLink,
  extractUrls,
} from './link-detection'

describe('extractUrls', () => {
  it('finds http(s) URLs and strips trailing punctuation', () => {
    expect(
      extractUrls(
        'yeh raha link https://www.tiktok.com/@user/video/1234567890. dekh lein!',
      ),
    ).toEqual(['https://www.tiktok.com/@user/video/1234567890'])
    expect(extractUrls('koi link nahi hai')).toEqual([])
    expect(extractUrls('')).toEqual([])
  })
})

describe('classifyServiceLink', () => {
  it('recognises TikTok video links incl. short links', () => {
    expect(
      classifyServiceLink('https://www.tiktok.com/@someuser/video/7391234567890123456'),
    ).toBe('tiktok_video')
    expect(classifyServiceLink('https://vm.tiktok.com/ZMabc123/')).toBe(
      'tiktok_video',
    )
    expect(classifyServiceLink('https://www.tiktok.com/@someuser')).toBe(
      'tiktok_video',
    )
  })

  it('recognises YouTube videos and Shorts', () => {
    expect(
      classifyServiceLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
    ).toBe('youtube_video')
    expect(classifyServiceLink('https://youtu.be/dQw4w9WgXcQ')).toBe(
      'youtube_video',
    )
    expect(
      classifyServiceLink('https://www.youtube.com/shorts/abc123XYZ'),
    ).toBe('youtube_video')
  })

  it('distinguishes Instagram posts from reels', () => {
    expect(classifyServiceLink('https://www.instagram.com/p/ABC123xyz/')).toBe(
      'instagram_post',
    )
    expect(classifyServiceLink('https://www.instagram.com/reel/ABC123xyz/')).toBe(
      'instagram_reel',
    )
  })

  it('distinguishes Facebook posts from pages', () => {
    expect(
      classifyServiceLink('https://www.facebook.com/somepage/posts/123456'),
    ).toBe('facebook_post')
    expect(classifyServiceLink('https://fb.watch/abc123/')).toBe('facebook_post')
    expect(classifyServiceLink('https://www.facebook.com/somepage')).toBe(
      'facebook_page',
    )
  })

  it('falls back to generic_url for other links', () => {
    expect(classifyServiceLink('https://example.com/video/1')).toBe(
      'generic_url',
    )
  })

  it('never classifies payment links as service links', () => {
    expect(classifyServiceLink('https://www.jazzcash.com.pk/pay/abc')).toBeNull()
    expect(classifyServiceLink('https://easypaisa.com.pk/pay/abc')).toBeNull()
  })

  it('returns null for unparseable input', () => {
    expect(classifyServiceLink('not a url')).toBeNull()
  })
})

describe('detectServiceLink', () => {
  it('detects the first service link in a message', () => {
    const found = detectServiceLink(
      'Sir ye video hai https://www.tiktok.com/@user/video/1234567890 is pe likes chahiye',
    )
    expect(found).toEqual({
      url: 'https://www.tiktok.com/@user/video/1234567890',
      serviceType: 'tiktok_video',
    })
  })

  it('returns null when there is no link', () => {
    expect(detectServiceLink('payment kar di hai, screenshot bhej di')).toBeNull()
    expect(detectServiceLink('payment kar di, paisa bhej diye')).toBeNull()
  })

  it('ignores a payment link even in a payment-confirmation message', () => {
    expect(
      detectServiceLink(
        'payment kar di hai https://www.jazzcash.com.pk/pay/abc screenshot bhej raha hoon',
      ),
    ).toBeNull()
  })

  it('skips a payment link and takes the service link after it', () => {
    const found = detectServiceLink(
      'payment link https://www.jazzcash.com.pk/pay/abc aur video https://youtu.be/dQw4w9WgXcQ',
    )
    expect(found?.serviceType).toBe('youtube_video')
  })
})
