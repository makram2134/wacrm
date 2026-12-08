import { describe, it, expect } from 'vitest'
import { buildSystemPrompt } from './defaults'
import {
  buildPriceListPromptSection,
  parseStorePrices,
} from '@/lib/store-prices'

const FIXTURE_ENTRIES = parseStorePrices({
  services: [
    { category: 'TikTok', name: 'TikTok 1000 Likes', price: 150 },
    { category: 'TikTok', name: 'TikTok 1000 Followers', price: 459 },
    { category: 'TikTok', name: 'TikTok 1000 Followers', price: 659 },
  ],
})

describe('buildSystemPrompt — price list (Feature 1)', () => {
  it('injects the verified price list and the do-not-guess rule', () => {
    const prompt = buildSystemPrompt({
      userPrompt: null,
      mode: 'auto_reply',
      priceList: buildPriceListPromptSection(FIXTURE_ENTRIES),
    })
    expect(prompt).toContain('1000 Likes — Rs 150')
    expect(prompt).toContain('1000 Followers — Rs 459 / Rs 659')
    expect(prompt).toContain('Quote ONLY prices from this list')
    expect(prompt).toContain('do NOT guess')
    expect(prompt).toContain('https://ah-vision-store.vercel.app/pricing.html')
  })

  it('omits the price section entirely when no list is given', () => {
    const prompt = buildSystemPrompt({ userPrompt: null, mode: 'auto_reply' })
    expect(prompt).not.toContain('Quote ONLY prices')
    expect(prompt).not.toContain('pricing.html')
  })
})

describe('buildSystemPrompt — sales section (Phase 1)', () => {
  const priceSection = buildPriceListPromptSection(FIXTURE_ENTRIES)
  const salesSection = 'Sales guidance — test section.'

  it('leaves the prompt unchanged when no salesSection is given', () => {
    const without = buildSystemPrompt({
      userPrompt: 'Be friendly.',
      mode: 'auto_reply',
      priceList: priceSection,
    })
    const withEmpty = buildSystemPrompt({
      userPrompt: 'Be friendly.',
      mode: 'auto_reply',
      priceList: priceSection,
      salesSection: '   ',
    })
    expect(withEmpty).toBe(without)
    expect(without).not.toContain('Sales guidance')
  })

  it('inserts the sales section exactly once, after the price list and before the business context', () => {
    const prompt = buildSystemPrompt({
      userPrompt: 'Be friendly.',
      mode: 'auto_reply',
      priceList: priceSection,
      salesSection,
    })
    expect(prompt.split(salesSection).length - 1).toBe(1)
    const priceIdx = prompt.indexOf('Verified store prices')
    const salesIdx = prompt.indexOf(salesSection)
    const contextIdx = prompt.indexOf('Business context and instructions:')
    expect(priceIdx).toBeGreaterThan(-1)
    expect(salesIdx).toBeGreaterThan(priceIdx)
    expect(contextIdx).toBeGreaterThan(salesIdx)
  })
})

describe('buildSystemPrompt — reply language (Feature 6)', () => {

  it('instructs a Roman Urdu reply for Hinglish', () => {
    const prompt = buildSystemPrompt({
      userPrompt: null,
      mode: 'auto_reply',
      replyLanguage: 'hinglish',
    })
    expect(prompt).toContain('Roman Urdu / Hinglish')
    expect(prompt).toContain('Latin script')
  })

  it('instructs an Urdu-script reply for Urdu', () => {
    const prompt = buildSystemPrompt({
      userPrompt: null,
      mode: 'auto_reply',
      replyLanguage: 'urdu',
    })
    expect(prompt).toContain('The customer wrote in Urdu (Urdu script)')
  })

  it('adds no extra language line for English', () => {
    const prompt = buildSystemPrompt({
      userPrompt: null,
      mode: 'auto_reply',
      replyLanguage: 'english',
    })
    expect(prompt).not.toContain('Roman Urdu / Hinglish')
    expect(prompt).not.toContain('The customer wrote in Urdu')
  })

  it('voice notes stay English — replyInEnglish overrides the detected language', () => {
    const prompt = buildSystemPrompt({
      userPrompt: null,
      mode: 'auto_reply',
      replyInEnglish: true,
      replyLanguage: 'hinglish',
    })
    expect(prompt).toContain('Reply in English')
    expect(prompt).not.toContain('The customer wrote in Roman Urdu')
  })
})
