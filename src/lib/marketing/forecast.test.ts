/**
 * Seasonal demand forecast — pure function tests (Phase 3, feature 13).
 * Offline: fixed `now` and fixed festival dates, no network, no Supabase.
 */
import { describe, it, expect } from 'vitest'
import {
  FESTIVAL_DATES,
  computeForecast,
  nextFestival,
  type OrderHistoryRow,
} from './forecast'

const NOW = new Date('2026-12-08T12:00:00Z')

/** Orders spread over ~6 months of history ending at NOW. */
function order(service: string, iso: string, status = 'order_placed'): OrderHistoryRow {
  return { service_name: service, created_at: iso, status }
}

describe('nextFestival', () => {
  it('picks the next upcoming festival and labels it approximate', () => {
    expect(nextFestival(FESTIVAL_DATES, NOW)).toEqual({
      name: 'Eid al-Fitr',
      date: '2027-03-20',
      approximate: true,
    })
  })

  it('rolls the earliest festival forward a year when all are past', () => {
    const result = nextFestival(FESTIVAL_DATES, new Date('2027-06-01T00:00:00Z'))
    expect(result?.name).toBe('Eid al-Fitr')
    expect(result?.date).toBe('2028-03-20')
    expect(result?.approximate).toBe(true)
  })

  it('returns null with no festival dates', () => {
    expect(nextFestival([], NOW)).toBeNull()
  })
})

describe('computeForecast', () => {
  it('compares the pre-festival window against the baseline monthly average', () => {
    // Last Eid al-Fitr is estimated at 2027-03-20 minus 354 days =
    // 2026-03-31, so the run-up window is 2026-03-01..2026-03-31.
    // History spans ~2026-06-08..2026-12-08 (6 months) plus the
    // March run-up orders, so earliest = 2026-03-10 -> ~9 months.
    const rows: OrderHistoryRow[] = [
      // Run-up to last Eid al-Fitr: 6 TikTok Likes orders in March.
      ...Array.from({ length: 6 }, (_, i) =>
        order('TikTok 1000 Likes', `2026-03-${String(10 + i).padStart(2, '0')}T10:00:00Z`),
      ),
      // Baseline history: 1 TikTok Likes order a month, Jun..Nov.
      ...['06', '07', '08', '09', '10', '11'].map((m) =>
        order('TikTok 1000 Likes', `2026-${m}-15T10:00:00Z`),
      ),
      // A service with no run-up orders at all.
      ...['06', '07', '08'].map((m) => order('Canva Pro (1 Month)', `2026-${m}-15T10:00:00Z`)),
    ]
    const result = computeForecast(rows, FESTIVAL_DATES, NOW)
    expect(result.nextFestival).toEqual({
      name: 'Eid al-Fitr',
      date: '2027-03-20',
      approximate: true,
    })
    expect(result.basisFestival.name).toBe('Eid al-Fitr')
    expect(result.disclaimer).toMatch(/not a guarantee/)
    const likes = result.services.find((s) => s.service === 'TikTok 1000 Likes')
    expect(likes).toBeDefined()
    expect(likes?.preFestivalOrders).toBe(6)
    // 12 total orders over ~9 months -> baseline ~1.3/month; 6 in the
    // run-up is a large positive uplift.
    expect(likes?.baselineMonthly).toBeGreaterThan(0)
    expect(likes?.expectedUpliftPct).toBeGreaterThan(100)
    expect(likes?.note).toMatch(/above the monthly average/)
    const canva = result.services.find((s) => s.service === 'Canva Pro (1 Month)')
    expect(canva?.preFestivalOrders).toBe(0)
    expect(canva?.expectedUpliftPct).toBe(-100)
    expect(canva?.note).toMatch(/No orders in the 30 days/)
  })

  it('excludes cancelled orders and ignores bad rows', () => {
    const rows: OrderHistoryRow[] = [
      order('TikTok 1000 Likes', '2026-03-10T10:00:00Z', 'cancelled'),
      order('TikTok 1000 Likes', '2026-03-11T10:00:00Z'),
      { service_name: '', created_at: '2026-03-11T10:00:00Z' },
      { service_name: 'TikTok 1000 Likes', created_at: 'not a date' },
    ]
    const result = computeForecast(rows, FESTIVAL_DATES, NOW)
    expect(result.services).toHaveLength(1)
    expect(result.services[0].preFestivalOrders).toBe(1)
  })

  it('returns no services when there is no order history', () => {
    const result = computeForecast([], FESTIVAL_DATES, NOW)
    expect(result.services).toEqual([])
    expect(result.nextFestival.name).toBe('Eid al-Fitr')
    expect(result.disclaimer).toMatch(/Estimate from past order history/)
  })

  it('sorts services by pre-festival orders first', () => {
    const rows: OrderHistoryRow[] = [
      order('Service A', '2026-03-10T10:00:00Z'),
      order('Service B', '2026-03-10T10:00:00Z'),
      order('Service B', '2026-03-11T10:00:00Z'),
      order('Service B', '2026-03-12T10:00:00Z'),
    ]
    const result = computeForecast(rows, FESTIVAL_DATES, NOW)
    expect(result.services.map((s) => s.service)).toEqual(['Service B', 'Service A'])
  })
})
