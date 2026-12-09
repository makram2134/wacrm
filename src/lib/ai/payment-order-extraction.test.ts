import { describe, expect, it } from 'vitest'
import {
  buildPaymentOrderExtractionPrompt,
  extractPaymentOrderDeterministic,
  parsePaymentOrderExtraction,
} from './payment-order-extraction'
import type { StorePriceEntry } from '../store-prices'

const PRICES: StorePriceEntry[] = [
  { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [150] },
  {
    category: 'TikTok',
    name: 'TikTok 1000 Followers',
    prices: [459, 589, 659],
  },
  { category: 'Instagram', name: 'Instagram 1000 Followers', prices: [919] },
]

describe('parsePaymentOrderExtraction', () => {
  it('parses a valid deal', () => {
    const parsed = parsePaymentOrderExtraction(
      '{"service_name": "TikTok 1000 Likes", "quantity": 2, "unit_price_rs": 150}',
    )
    expect(parsed).toEqual({
      ok: true,
      deal: {
        serviceName: 'TikTok 1000 Likes',
        quantity: 2,
        unitPriceRs: 150,
      },
    })
  })

  it('parses a fenced JSON answer and defaults the quantity', () => {
    const parsed = parsePaymentOrderExtraction(
      '```json\n{"service_name": "TikTok 1000 Likes", "unit_price_rs": null}\n```',
    )
    expect(parsed).toEqual({
      ok: true,
      deal: {
        serviceName: 'TikTok 1000 Likes',
        quantity: 1,
        unitPriceRs: null,
      },
    })
  })

  it('treats the unclear sentinel as not-ok, with the reason', () => {
    const parsed = parsePaymentOrderExtraction(
      '{"unclear": true, "reason": "the chat never says what was ordered"}',
    )
    expect(parsed).toEqual({
      ok: false,
      reason: 'the chat never says what was ordered',
    })
  })

  it.each([
    ['not json at all', 'model answer was not valid JSON'],
    ['{"quantity": 2}', 'model answer has no service_name'],
    [
      '{"service_name": "TikTok 1000 Likes", "quantity": 0}',
      'model answer has an invalid quantity',
    ],
    [
      '{"service_name": "TikTok 1000 Likes", "quantity": 2.5}',
      'model answer has an invalid quantity',
    ],
    [
      '{"service_name": "TikTok 1000 Likes", "unit_price_rs": -5}',
      'model answer has an invalid unit_price_rs',
    ],
    ['[]', 'model answer was not a JSON object'],
  ])('rejects %s', (text, reason) => {
    expect(parsePaymentOrderExtraction(text)).toEqual({
      ok: false,
      reason,
    })
  })
})

describe('buildPaymentOrderExtractionPrompt', () => {
  it('inlines the screenshot amount and the verified price list', () => {
    const prompt = buildPaymentOrderExtractionPrompt({
      priceListSection: 'TikTok: 1000 Likes — Rs 150',
      amountRs: 150,
    })
    expect(prompt).toContain('Rs 150')
    expect(prompt).toContain('TikTok: 1000 Likes — Rs 150')
    expect(prompt).toContain('payment screenshot shows Rs 150')
  })

  it('says plainly when no amount was read', () => {
    const prompt = buildPaymentOrderExtractionPrompt({
      priceListSection: 'TikTok: 1000 Likes — Rs 150',
      amountRs: null,
    })
    expect(prompt).toContain('No amount could be read')
  })
})

describe('extractPaymentOrderDeterministic', () => {
  it('matches a named service and resolves a single tier', () => {
    const deal = extractPaymentOrderDeterministic({
      messages: [
        { role: 'user', content: 'mujhe TikTok 1000 Likes chahiye' },
      ],
      priceEntries: PRICES,
      amountRs: 150,
    })
    expect(deal).toEqual({
      serviceName: 'TikTok 1000 Likes',
      quantity: 1,
      unitPriceRs: 150,
      source: 'chat',
    })
  })

  it('reads a stated quantity and disambiguates a tier by amount', () => {
    const deal = extractPaymentOrderDeterministic({
      messages: [
        {
          role: 'user',
          content: '2 pcs TikTok 1000 Followers chahiye, payment bhej di',
        },
      ],
      priceEntries: PRICES,
      amountRs: 1178,
    })
    expect(deal).toEqual({
      serviceName: 'TikTok 1000 Followers',
      quantity: 2,
      unitPriceRs: 589,
      source: 'chat',
    })
  })

  it('leaves the price null for a multi-tier service with no amount', () => {
    const deal = extractPaymentOrderDeterministic({
      messages: [
        { role: 'user', content: 'TikTok 1000 Followers chahiye' },
      ],
      priceEntries: PRICES,
      amountRs: null,
    })
    expect(deal?.serviceName).toBe('TikTok 1000 Followers')
    expect(deal?.unitPriceRs).toBeNull()
  })

  it('returns null when the chat names no verified service', () => {
    expect(
      extractPaymentOrderDeterministic({
        messages: [{ role: 'user', content: 'Netflix premium chahiye' }],
        priceEntries: PRICES,
        amountRs: 500,
      }),
    ).toBeNull()
  })

  it('returns null for an empty chat', () => {
    expect(
      extractPaymentOrderDeterministic({
        messages: [],
        priceEntries: PRICES,
        amountRs: 150,
      }),
    ).toBeNull()
  })
})
