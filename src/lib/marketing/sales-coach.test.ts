/**
 * AI sales coach — pure function tests (Phase 3, feature 15).
 * Offline: no network, no Supabase, no LLM.
 */
import { describe, it, expect } from 'vitest'
import { buildSalesCoach, mostAskedService } from './sales-coach'

describe('mostAskedService', () => {
  it('returns the most frequent service and ignores blanks', () => {
    expect(
      mostAskedService([
        { service_name: 'TikTok 1000 Likes' },
        { service_name: 'TikTok 1000 Likes' },
        { service_name: 'Canva Pro (1 Month)' },
        { service_name: null },
        { service_name: '  ' },
      ]),
    ).toBe('TikTok 1000 Likes')
  })

  it('breaks ties alphabetically and returns null with no usable rows', () => {
    expect(
      mostAskedService([{ service_name: 'Zebra' }, { service_name: 'Alpha' }]),
    ).toBe('Alpha')
    expect(mostAskedService([{ service_name: null }])).toBeNull()
    expect(mostAskedService([])).toBeNull()
  })
})

describe('buildSalesCoach', () => {
  it('counts non-cancelled orders and sums stored totals', () => {
    const coach = buildSalesCoach({
      yesterdayOrders: [
        { service_name: 'TikTok 1000 Likes', total_rs: 150, status: 'delivered' },
        { service_name: 'TikTok 1000 Likes', total_rs: '150', status: 'payment_done' },
        { service_name: 'Canva Pro (1 Month)', total_rs: 299, status: 'cancelled' },
        { service_name: 'Canva Pro (1 Month)', total_rs: null, status: 'order_placed' },
      ],
      priceQuestions: [],
      dueFollowUps: [],
    })
    expect(coach.soldYesterday).toBe(3)
    expect(coach.revenueYesterdayRs).toBe(300)
    expect(coach.mostAskedService).toBeNull()
    expect(coach.followUpNames).toEqual([])
    expect(coach.tip).toMatch(/3 orders worth Rs 300/)
  })

  it('leads with due follow-ups plus the most-asked service', () => {
    const coach = buildSalesCoach({
      yesterdayOrders: [{ service_name: 'TikTok 1000 Likes', total_rs: 150, status: 'delivered' }],
      priceQuestions: [
        { service_name: 'TikTok 1000 Likes' },
        { service_name: 'TikTok 1000 Likes' },
        { service_name: 'Canva Pro (1 Month)' },
      ],
      dueFollowUps: [
        { name: 'Ayesha', service_name: 'TikTok 1000 Likes' },
        { name: null, phone: '+92 300 1111111' },
        { name: 'Ayesha' },
      ],
    })
    expect(coach.mostAskedService).toBe('TikTok 1000 Likes')
    expect(coach.followUpNames).toEqual(['Ayesha', '+92 300 1111111'])
    expect(coach.tip).toMatch(/2 follow-ups due — start with Ayesha\./)
    expect(coach.tip).toMatch(/most-asked service/)
  })

  it('caps follow-up names at 5 and notes the remainder', () => {
    const coach = buildSalesCoach({
      yesterdayOrders: [],
      priceQuestions: [],
      dueFollowUps: Array.from({ length: 7 }, (_, i) => ({ name: `Customer ${i + 1}` })),
    })
    expect(coach.followUpNames).toHaveLength(5)
    expect(coach.tip).toMatch(/7 follow-ups due — start with Customer 1 \(\+2 more\)/)
  })

  it('pushes the most-asked service when nothing sold yesterday', () => {
    const coach = buildSalesCoach({
      yesterdayOrders: [],
      priceQuestions: [{ service_name: 'Canva Pro (1 Month)' }],
      dueFollowUps: [],
    })
    expect(coach.tip).toMatch(/No sales yesterday, but Canva Pro \(1 Month\) was the most-asked service/)
  })

  it('falls back to the empty-day tip with no data at all', () => {
    const coach = buildSalesCoach({ yesterdayOrders: [], priceQuestions: [], dueFollowUps: [] })
    expect(coach).toEqual({
      soldYesterday: 0,
      revenueYesterdayRs: 0,
      mostAskedService: null,
      followUpNames: [],
      tip: 'No sales or price questions yesterday — check the inbox for new leads.',
    })
  })
})
