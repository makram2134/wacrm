/**
 * Seasonal demand forecast (Phase 3, feature 13).
 *
 * Pure function over past orders — no Supabase, no network.
 *
 * How the estimate works (and what it is NOT):
 *
 * - Festival dates are APPROXIMATE (lunar-calendar dates shift year
 *   to year). They are labelled as such everywhere they surface.
 * - For the NEXT festival, we look at the 30 days before the LAST
 *   occurrence of that same festival — estimated as one lunar year
 *   (~354 days) before the listed date — and compare that window's
 *   orders against the service's baseline monthly average (total
 *   orders ÷ months of order history, minimum one month).
 * - `expectedUpliftPct` is therefore a backward-looking estimate:
 *   "last time, in the run-up to this festival, this service sold
 *   X% above/below its usual monthly average". It is an estimate
 *   from past order history, NEVER a guarantee of future sales.
 * - Cancelled orders are excluded — a cancelled order is not demand.
 * - A service with no orders in the pre-festival window scores
 *   -100% (zero demand in that window vs its baseline); the note
 *   says so plainly instead of hiding it.
 */

export interface FestivalDate {
  name: string
  /** Approximate festival date, `YYYY-MM-DD`. */
  date: string
  approximate?: boolean
}

/**
 * Festival dates are APPROXIMATE — Eid follows the lunar calendar
 * and the exact date is confirmed by moon sighting closer to the
 * time. Do not present these as exact.
 */
export const FESTIVAL_DATES: FestivalDate[] = [
  { name: 'Eid al-Fitr', date: '2027-03-20', approximate: true },
  { name: 'Eid al-Adha', date: '2027-05-27', approximate: true },
]

/** One lunar year, used to estimate the previous occurrence of a festival. */
export const LUNAR_YEAR_DAYS = 354

export const FORECAST_DISCLAIMER =
  'Estimate from past order history only — not a guarantee of future sales. Festival dates are approximate.'

export interface OrderHistoryRow {
  service_name: string
  created_at: string
  status?: string | null
}

export interface FestivalForecast {
  name: string
  date: string
  approximate: boolean
}

export interface ServiceForecast {
  service: string
  /** Average orders per month over the account's order history. */
  baselineMonthly: number
  /** Orders in the 30 days before the last occurrence of the festival. */
  preFestivalOrders: number
  /** (preFestivalOrders - baseline) / baseline, whole percent. */
  expectedUpliftPct: number
  /** Short plain-language reason for the estimate. */
  note: string
}

export interface DemandForecast {
  nextFestival: FestivalForecast
  /** The past festival occurrence the estimate is measured against. */
  basisFestival: FestivalForecast
  services: ServiceForecast[]
  disclaimer: string
}

const DAY_MS = 24 * 60 * 60 * 1000

function parseDay(date: string): Date | null {
  const parsed = Date.parse(`${date}T00:00:00Z`)
  return Number.isNaN(parsed) ? null : new Date(parsed)
}

function formatDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function startOfDayUtc(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
}

/** The next festival on or after `now` (date-compared, UTC). Rolls the earliest forward a year when all are past. */
export function nextFestival(
  festivalDates: FestivalDate[],
  now: Date = new Date(),
): FestivalForecast | null {
  const today = startOfDayUtc(now)
  const parsed = festivalDates
    .map((f) => ({ festival: f, at: parseDay(f.date) }))
    .filter((f): f is { festival: FestivalDate; at: Date } => f.at !== null)
    .sort((a, b) => a.at.getTime() - b.at.getTime())
  if (parsed.length === 0) return null
  for (const { festival, at } of parsed) {
    if (at.getTime() >= today.getTime()) {
      return { name: festival.name, date: formatDay(at), approximate: festival.approximate ?? true }
    }
  }
  // All listed festivals are past — roll the earliest forward one
  // Gregorian year so there is always a "next" festival to plan for.
  const first = parsed[0]
  const rolled = new Date(first.at)
  rolled.setUTCFullYear(rolled.getUTCFullYear() + 1)
  return {
    name: first.festival.name,
    date: formatDay(rolled),
    approximate: first.festival.approximate ?? true,
  }
}

/** Previous occurrence of a festival, estimated one lunar year earlier. */
function previousOccurrence(festival: FestivalForecast): FestivalForecast {
  const at = parseDay(festival.date)
  if (!at) return festival
  const prev = new Date(at.getTime() - LUNAR_YEAR_DAYS * DAY_MS)
  return { name: festival.name, date: formatDay(prev), approximate: true }
}

export function computeForecast(
  orderRows: OrderHistoryRow[],
  festivalDates: FestivalDate[] = FESTIVAL_DATES,
  now: Date = new Date(),
): DemandForecast {
  const upcoming = nextFestival(festivalDates, now)
  const basis = upcoming ? previousOccurrence(upcoming) : null

  const empty: DemandForecast = {
    nextFestival: upcoming ?? { name: '', date: '', approximate: true },
    basisFestival: basis ?? { name: '', date: '', approximate: true },
    services: [],
    disclaimer: FORECAST_DISCLAIMER,
  }
  if (!upcoming || !basis) return empty

  const valid: { service: string; at: number }[] = []
  for (const row of orderRows) {
    if (!row || typeof row.service_name !== 'string' || !row.service_name.trim()) continue
    if (row.status === 'cancelled') continue
    const at = Date.parse(row.created_at)
    if (Number.isNaN(at)) continue
    valid.push({ service: row.service_name.trim(), at })
  }
  if (valid.length === 0) return empty

  const earliest = Math.min(...valid.map((r) => r.at))
  const spanDays = Math.max(0, (now.getTime() - earliest) / DAY_MS)
  const monthsOfHistory = Math.max(1, spanDays / 30)

  const basisAt = Date.parse(`${basis.date}T00:00:00Z`)
  const windowStart = basisAt - 30 * DAY_MS
  const windowEnd = basisAt

  const totals = new Map<string, number>()
  const preFestival = new Map<string, number>()
  for (const row of valid) {
    totals.set(row.service, (totals.get(row.service) ?? 0) + 1)
    if (row.at >= windowStart && row.at < windowEnd) {
      preFestival.set(row.service, (preFestival.get(row.service) ?? 0) + 1)
    }
  }

  const services: ServiceForecast[] = [...totals.entries()]
    .map(([service, total]) => {
      const baselineMonthly = Math.round((total / monthsOfHistory) * 10) / 10
      const pre = preFestival.get(service) ?? 0
      const expectedUpliftPct =
        baselineMonthly > 0 ? Math.round(((pre - baselineMonthly) / baselineMonthly) * 100) : 0
      const note =
        pre === 0
          ? `No orders in the 30 days before the last ${basis.name} — demand was below the usual monthly average.`
          : expectedUpliftPct > 0
            ? `Orders ran ${expectedUpliftPct}% above the monthly average in the 30 days before the last ${basis.name}.`
            : expectedUpliftPct < 0
              ? `Orders ran ${Math.abs(expectedUpliftPct)}% below the monthly average in the 30 days before the last ${basis.name}.`
              : `Orders matched the monthly average in the 30 days before the last ${basis.name}.`
      return { service, baselineMonthly, preFestivalOrders: pre, expectedUpliftPct, note }
    })
    .sort((a, b) => b.preFestivalOrders - a.preFestivalOrders || b.baselineMonthly - a.baselineMonthly)

  return { ...empty, services }
}
