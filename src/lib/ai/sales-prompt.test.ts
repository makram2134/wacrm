import { describe, it, expect } from 'vitest'
import { buildSalesPromptSection } from './sales-prompt'

describe('buildSalesPromptSection', () => {
  it('returns empty string when everything is empty or absent', () => {
    expect(buildSalesPromptSection({})).toBe('')
    expect(buildSalesPromptSection({ settings: null, bundles: [], objections: [], faqs: [], combos: [] })).toBe('')
    expect(buildSalesPromptSection({ settings: {} })).toBe('')
    // Blank rows do not count as content.
    expect(
      buildSalesPromptSection({
        bundles: [{ name: '  ', priceRs: 100, itemsSummary: '' }],
        objections: [{ trigger: '', reply: 'x' }],
        faqs: [{ question: 'q', answer: '' }],
      }),
    ).toBe('')
  })

  it('teaches the sales flow and never invents prices', () => {
    const section = buildSalesPromptSection({
      settings: { negotiationMaxDiscountPct: 10 },
    })
    expect(section).toContain('Sales guidance')
    expect(section).toContain('JazzCash')
    expect(section).toContain('Easypaisa')
    expect(section).toContain('Never invent a price')
    expect(section).toContain('up to 10% off')
    expect(section).toContain('NEVER more than that')
    expect(section).toContain('[[HANDOFF]]')
  })

  it('respects the negotiation floor in the text', () => {
    const section = buildSalesPromptSection({
      settings: { negotiationMaxDiscountPct: 5 },
    })
    expect(section).toContain('up to 5% off')
    expect(section).not.toContain('10%')
    // A floor above 100 is clamped, never printed as-is.
    const clamped = buildSalesPromptSection({
      settings: { negotiationMaxDiscountPct: 250 },
    })
    expect(clamped).toContain('up to 100% off')
    expect(clamped).not.toContain('250%')
  })

  it('includes loyalty and referral discounts when set', () => {
    const section = buildSalesPromptSection({
      settings: { loyaltyDiscountPct: 5, referralDiscountPct: 15 },
    })
    expect(section).toContain('returning customers may be offered 5% off')
    expect(section).toContain('referred by someone else may be offered 15% off')
  })

  it('repeats only the bundle prices passed in', () => {
    const section = buildSalesPromptSection({
      bundles: [
        { name: 'TikTok Starter', priceRs: 299, itemsSummary: '1K Likes + 1K Views' },
        { name: 'IG Boost', priceRs: 999, itemsSummary: '' },
      ],
    })
    expect(section).toContain('TikTok Starter — Rs 299 (1K Likes + 1K Views)')
    expect(section).toContain('IG Boost — Rs 999')
    expect(section).not.toContain('Rs 150')
  })

  it('includes objections and FAQs verbatim', () => {
    const section = buildSalesPromptSection({
      objections: [{ trigger: 'too expensive', reply: 'It is the cheapest verified rate.' }],
      faqs: [{ question: 'How long does delivery take?', answer: 'Usually within 24 hours.' }],
    })
    expect(section).toContain('If they say "too expensive": It is the cheapest verified rate.')
    expect(section).toContain('Q: How long does delivery take?')
    expect(section).toContain('A: Usually within 24 hours.')
  })

  it('suggests one related combo per chosen service with verified prices', () => {
    const section = buildSalesPromptSection({
      combos: [
        {
          serviceName: 'TikTok 1000 Likes',
          related: [
            { name: 'TikTok 1000 Views', priceRs: 50 },
            { name: 'TikTok 1000 Followers', priceRs: 459 },
          ],
        },
      ],
    })
    expect(section).toContain('After TikTok 1000 Likes, suggest:')
    expect(section).toContain('TikTok 1000 Views — Rs 50')
    expect(section).toContain('TikTok 1000 Followers — Rs 459')
  })

  it("renders the customer's open orders from real data only", () => {
    const section = buildSalesPromptSection({
      customerOrders: [
        {
          id: 'abcdef12-3456-7890-abcd-ef1234567890',
          service_name: 'TikTok 1000 Likes',
          status: 'order_placed',
          amountDueRs: 300,
        },
        {
          id: '12345678-3456-7890-abcd-ef1234567890',
          service_name: 'CapCut Pro Monthly',
          status: 'payment_done',
          amountDueRs: 0,
        },
      ],
    })
    expect(section).toContain("CUSTOMER'S ORDERS")
    expect(section).toContain('Order #abcdef12 — TikTok 1000 Likes')
    expect(section).toContain('Order placed — payment pending')
    expect(section).toContain('Amount due: Rs 300')
    expect(section).toContain('Order #12345678 — CapCut Pro Monthly')
    expect(section).toContain('Payment received — preparing delivery')
    expect(section).toContain('Amount due: Rs 0')
    expect(section).toContain('never invent an order')
  })

  it('renders no orders block when customerOrders is empty', () => {
    expect(buildSalesPromptSection({ customerOrders: [] })).toBe('')
    expect(
      buildSalesPromptSection({
        settings: { negotiationMaxDiscountPct: 10 },
        customerOrders: [],
      }),
    ).not.toContain("CUSTOMER'S ORDERS")
  })

  it('asks for the service link only when collectServiceLink is set (Feature 9)', () => {
    const section = buildSalesPromptSection({ collectServiceLink: true })
    expect(section).toContain('SERVICE LINK')
    expect(section).toContain('TikTok video link')
    expect(section).toContain('Instagram post/reel link')
    expect(section).toContain('do not promise a delivery time')
    expect(section).toContain('never invent a link')
    // Off by default — no link instruction without a confirmed payment.
    expect(buildSalesPromptSection({})).toBe('')
    expect(buildSalesPromptSection({ collectServiceLink: false })).toBe('')
  })
})
