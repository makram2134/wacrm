import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { FALLBACK_PRICES } from '../store-prices'
import {
  loadSalesKnowledge,
  bundleItemsSummary,
  withCombosForMessage,
  EMPTY_SALES_KNOWLEDGE,
} from './sales-knowledge'

interface TableRows {
  sales_settings: Record<string, unknown> | null
  bundles: Record<string, unknown>[]
  ai_objections: Record<string, unknown>[]
  ai_faq_entries: Record<string, unknown>[]
}

/** Minimal chainable fake: from(table).select().eq().eq() / .maybeSingle(). */
function makeDb(rows: Partial<TableRows>, opts?: { throwOn?: string; errorOn?: string }) {
  const db = {
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          eq: () => {
            if (opts?.throwOn === table) throw new Error(`boom: ${table}`)
            if (opts?.errorOn === table) {
              return Promise.resolve({ data: null, error: { message: 'missing table' } })
            }
            const data = (rows as TableRows)[table as keyof TableRows]
            return Promise.resolve({ data: Array.isArray(data) ? data : [], error: null })
          },
          maybeSingle: () => {
            if (opts?.throwOn === table) throw new Error(`boom: ${table}`)
            if (opts?.errorOn === table) {
              return Promise.resolve({ data: null, error: { message: 'missing table' } })
            }
            return Promise.resolve({ data: (rows as TableRows)[table as keyof TableRows] ?? null, error: null })
          },
        }),
      }),
    }),
  }
  return db as unknown as SupabaseClient
}

describe('loadSalesKnowledge', () => {
  it('loads settings, bundles, objections and FAQs from the account rows', async () => {
    const db = makeDb({
      sales_settings: {
        negotiation_max_discount_pct: 10,
        loyalty_discount_pct: 5,
        referral_discount_pct: null,
      },
      bundles: [
        {
          name: 'TikTok Starter',
          bundle_price_rs: 299,
          items: [
            { service_name: 'TikTok 1000 Likes', quantity: 1, unit_price_rs: 150 },
          ],
        },
      ],
      ai_objections: [{ trigger: 'too expensive', reply: 'Cheapest verified rate.' }],
      ai_faq_entries: [{ question: 'Delivery time?', answer: 'Within 24h.' }],
    })
    const result = await loadSalesKnowledge(db, 'acc-1')
    expect(result.settings).toEqual({
      negotiationMaxDiscountPct: 10,
      loyaltyDiscountPct: 5,
      referralDiscountPct: null,
    })
    expect(result.bundles).toEqual([
      {
        name: 'TikTok Starter',
        priceRs: 299,
        itemsSummary: '1x TikTok 1000 Likes',
      },
    ])
    expect(result.objections).toEqual([
      { trigger: 'too expensive', reply: 'Cheapest verified rate.' },
    ])
    expect(result.faqs).toEqual([{ question: 'Delivery time?', answer: 'Within 24h.' }])
    expect(result.combos).toEqual([])
  })

  it('returns empty defaults when the tables are missing (error)', async () => {
    // Every query throws (e.g. relations do not exist yet) — the
    // loader must still resolve with empty defaults, never reject.
    const throwing = {
      from: () => ({
        select: () => ({
          eq: () => {
            throw new Error('relation does not exist')
          },
        }),
      }),
    } as unknown as SupabaseClient
    await expect(loadSalesKnowledge(throwing, 'acc-1')).resolves.toEqual(
      EMPTY_SALES_KNOWLEDGE,
    )
  })

  it('fails open per-table: a broken bundles query keeps the other sections', async () => {
    const db = makeDb(
      {
        sales_settings: { negotiation_max_discount_pct: 10 },
        ai_objections: [{ trigger: 't', reply: 'r' }],
        ai_faq_entries: [],
      },
      { throwOn: 'bundles' },
    )
    const result = await loadSalesKnowledge(db, 'acc-1')
    expect(result.settings?.negotiationMaxDiscountPct).toBe(10)
    expect(result.bundles).toEqual([])
    expect(result.objections).toEqual([{ trigger: 't', reply: 'r' }])
  })

  it('drops malformed rows and ignores all-null settings', async () => {
    const db = makeDb({
      sales_settings: {
        negotiation_max_discount_pct: null,
        loyalty_discount_pct: null,
        referral_discount_pct: null,
      },
      bundles: [
        {
          name: 'Good',
          bundle_price_rs: 100,
          items: [{ service_name: 'TikTok 1000 Likes', quantity: 2 }],
        },
        { name: '', bundle_price_rs: 100, items: [] },
        { name: 'NoPrice', bundle_price_rs: 'free', items: [] },
      ],
      ai_objections: [],
      ai_faq_entries: [],
    })
    const result = await loadSalesKnowledge(db, 'acc-1')
    expect(result.settings).toBeNull()
    expect(result.bundles).toEqual([
      { name: 'Good', priceRs: 100, itemsSummary: '2x TikTok 1000 Likes' },
    ])
  })

  it('summarises bundle items, skipping malformed ones', () => {
    expect(
      bundleItemsSummary([
        { service_name: 'TikTok 1000 Likes', quantity: 1 },
        { service_name: 'TikTok 1000 Views', quantity: 2 },
        { service_name: '', quantity: 1 },
        { quantity: 3 },
        'not-an-object',
      ]),
    ).toBe('1x TikTok 1000 Likes, 2x TikTok 1000 Views')
    expect(bundleItemsSummary(null)).toBe('')
    expect(bundleItemsSummary('x')).toBe('')
    expect(bundleItemsSummary([])).toBe('')
  })
})

describe('withCombosForMessage', () => {
  it('derives related combos for the service in the message', () => {
    const result = withCombosForMessage(
      EMPTY_SALES_KNOWLEDGE,
      FALLBACK_PRICES,
      'TikTok 1000 Likes ki price kya hai?',
    )
    expect(result.combos).toHaveLength(1)
    expect(result.combos[0].serviceName).toBe('TikTok 1000 Likes')
    expect(result.combos[0].related.length).toBeGreaterThan(0)
    // Only verified prices, never invented ones.
    for (const rel of result.combos[0].related) {
      const entry = FALLBACK_PRICES.find((e) => e.name === rel.name)
      expect(entry).toBeDefined()
      expect(rel.priceRs).toBe(Math.min(...(entry?.prices ?? [0])))
    }
  })

  it('leaves knowledge unchanged when no service matches', () => {
    const result = withCombosForMessage(
      EMPTY_SALES_KNOWLEDGE,
      FALLBACK_PRICES,
      'hello, kya haal hai?',
    )
    expect(result).toBe(EMPTY_SALES_KNOWLEDGE)
    expect(
      withCombosForMessage(EMPTY_SALES_KNOWLEDGE, FALLBACK_PRICES, ''),
    ).toBe(EMPTY_SALES_KNOWLEDGE)
    expect(
      withCombosForMessage(EMPTY_SALES_KNOWLEDGE, FALLBACK_PRICES, null),
    ).toBe(EMPTY_SALES_KNOWLEDGE)
  })
})
