import { describe, it, expect } from 'vitest'
import { FALLBACK_PRICES } from '@/lib/store-prices'
import { detectBuyingIntent } from './buying-intent'

const ENTRIES = FALLBACK_PRICES

describe('detectBuyingIntent', () => {
  it('is high when a real service meets strong order intent', () => {
    expect(detectBuyingIntent('mujhe TikTok 1000 Likes chahiye, order karna hai', ENTRIES)).toEqual({
      intent: true,
      serviceName: 'TikTok 1000 Likes',
      confidence: 'high',
    })
    expect(detectBuyingIntent('TikTok 1000 Followers bhej do', ENTRIES)).toEqual({
      intent: true,
      serviceName: 'TikTok 1000 Followers',
      confidence: 'high',
    })
    expect(detectBuyingIntent('I want to buy TikTok followers', ENTRIES)).toEqual({
      intent: true,
      serviceName: 'TikTok 1000 Followers',
      confidence: 'high',
    })
    expect(detectBuyingIntent('Instagram 1000 Likes lena hai, payment kar dunga', ENTRIES)).toEqual({
      intent: true,
      serviceName: 'Instagram 1000 Likes',
      confidence: 'high',
    })
    expect(detectBuyingIntent('Canva Pro book karo', ENTRIES)).toEqual({
      intent: true,
      // Both Canva tiers tie on tokens; lookup prefers the shorter name.
      serviceName: 'Canva Pro (1 Year)',
      confidence: 'high',
    })
  })

  it('is low for strong intent without a confident service match', () => {
    expect(detectBuyingIntent('mujhe order karna hai', ENTRIES)).toEqual({
      intent: true,
      serviceName: null,
      confidence: 'low',
    })
    expect(detectBuyingIntent('bhej do bhai', ENTRIES)).toEqual({
      intent: true,
      serviceName: null,
      confidence: 'low',
    })
    expect(detectBuyingIntent('I want to buy something', ENTRIES)).toEqual({
      intent: true,
      serviceName: null,
      confidence: 'low',
    })
  })

  it('is low for a matched service with only weak intent (bare chahiye)', () => {
    expect(detectBuyingIntent('TikTok 1000 Likes chahiye', ENTRIES)).toEqual({
      intent: true,
      serviceName: 'TikTok 1000 Likes',
      confidence: 'low',
    })
  })

  it('is false for pure price questions', () => {
    expect(detectBuyingIntent('TikTok 1000 Likes kitne ka hai?', ENTRIES)).toEqual({
      intent: false,
      serviceName: null,
      confidence: 'low',
    })
    expect(detectBuyingIntent('Instagram followers price?', ENTRIES)).toEqual({
      intent: false,
      serviceName: null,
      confidence: 'low',
    })
  })

  it('is false for greetings and chit-chat', () => {
    expect(detectBuyingIntent('Assalam o alaikum', ENTRIES)).toEqual({
      intent: false,
      serviceName: null,
      confidence: 'low',
    })
    expect(detectBuyingIntent('', ENTRIES)).toEqual({
      intent: false,
      serviceName: null,
      confidence: 'low',
    })
  })

  it('is false for complaints and status checks even when they name a service', () => {
    expect(detectBuyingIntent('mere TikTok likes nahi aaye', ENTRIES)).toEqual({
      intent: false,
      serviceName: null,
      confidence: 'low',
    })
    expect(detectBuyingIntent('mere TikTok likes order ka status kya hai?', ENTRIES)).toEqual({
      intent: false,
      serviceName: null,
      confidence: 'low',
    })
    expect(detectBuyingIntent('refund chahiye, TikTok likes fake nikle', ENTRIES)).toEqual({
      intent: false,
      serviceName: null,
      confidence: 'low',
    })
  })

  it('does not match unknown services', () => {
    expect(detectBuyingIntent('Netflix premium bhej do', ENTRIES)).toEqual({
      intent: true,
      serviceName: null,
      confidence: 'low',
    })
  })
})
