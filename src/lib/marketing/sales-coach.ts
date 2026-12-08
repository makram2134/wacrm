/**
 * AI sales coach (Phase 3, feature 15) — dashboard card ONLY.
 *
 * In-app only: nothing is sent on WhatsApp and there is no cron job,
 * same as the daily report card. The tip is generated from RULES
 * over yesterday's data, not from an LLM — it is a one-line
 * suggestion derived from what actually happened (which service
 * customers asked about most, who has a follow-up due, whether
 * anything sold yesterday).
 *
 * Inputs are already scoped by the API route:
 * - `yesterdayOrders`: orders created on the previous Asia/Karachi
 *   calendar day (same window as the daily report).
 * - `priceQuestions`: follow_ups rows for price questions
 *   (`kind = 'price_question'`, or `kind` null on pre-074 rows —
 *   the follow-up runner treats those as price questions).
 * - `dueFollowUps`: follow_ups rows due/overdue (pending/queued,
 *   `scheduled_for` at or before now) with the contact's display
 *   name (or phone when no name is stored).
 */

export interface YesterdayOrderRow {
  service_name: string
  /** NUMERIC comes back as a number (or, defensively, a string). */
  total_rs: number | string | null
  status?: string | null
}

export interface PriceQuestionRow {
  service_name: string | null
}

export interface DueFollowUpRow {
  /** Contact display name, or phone when no name is stored. */
  name: string | null
  phone?: string | null
  service_name?: string | null
}

export interface SalesCoachInput {
  yesterdayOrders: YesterdayOrderRow[]
  priceQuestions: PriceQuestionRow[]
  dueFollowUps: DueFollowUpRow[]
}

export interface SalesCoach {
  /** Non-cancelled orders placed yesterday. */
  soldYesterday: number
  /** Sum of stored `total_rs` over those orders (rupees). */
  revenueYesterdayRs: number
  /** Most-asked service across price-question follow-ups, or null. */
  mostAskedService: string | null
  /** Up to 5 distinct due follow-up contacts (display names). */
  followUpNames: string[]
  /** One-line, rule-derived suggestion. */
  tip: string
}

/** How many due follow-up names the card shows. */
export const MAX_FOLLOW_UP_NAMES = 5

/** Most-asked service: highest count wins; ties break alphabetically. */
export function mostAskedService(priceQuestions: PriceQuestionRow[]): string | null {
  const counts = new Map<string, number>()
  for (const row of priceQuestions) {
    const service = row.service_name?.trim()
    if (!service) continue
    counts.set(service, (counts.get(service) ?? 0) + 1)
  }
  let best: string | null = null
  let bestCount = 0
  for (const [service, count] of [...counts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (count > bestCount) {
      best = service
      bestCount = count
    }
  }
  return best
}

export function buildSalesCoach(input: SalesCoachInput): SalesCoach {
  let soldYesterday = 0
  let revenueYesterdayRs = 0
  for (const row of input.yesterdayOrders) {
    if (row.status === 'cancelled') continue
    soldYesterday += 1
    const amount = Number(row.total_rs)
    if (Number.isFinite(amount)) revenueYesterdayRs += amount
  }

  const mostAsked = mostAskedService(input.priceQuestions)

  const seen = new Set<string>()
  const allNames: string[] = []
  for (const row of input.dueFollowUps) {
    const display = row.name?.trim() || row.phone?.trim() || ''
    if (!display || seen.has(display)) continue
    seen.add(display)
    allNames.push(display)
  }
  const followUpNames = allNames.slice(0, MAX_FOLLOW_UP_NAMES)

  const dueCount = allNames.length
  const firstName = followUpNames[0]
  const extra = dueCount > followUpNames.length ? ` (+${dueCount - followUpNames.length} more)` : ''
  const duePhrase =
    dueCount > 0 && firstName
      ? `${dueCount} follow-up${dueCount === 1 ? '' : 's'} due — start with ${firstName}${extra}`
      : null

  let tip: string
  if (duePhrase && mostAsked) {
    tip = `${duePhrase}. ${mostAsked} was the most-asked service — mention it in the follow-up.`
  } else if (mostAsked && soldYesterday === 0) {
    tip = `No sales yesterday, but ${mostAsked} was the most-asked service — push it to today's askers first.`
  } else if (mostAsked && soldYesterday > 0) {
    tip =
      `${mostAsked} was the most-asked service — offer it to today's price askers ` +
      `while yesterday's ${soldYesterday} order${soldYesterday === 1 ? '' : 's'} ${soldYesterday === 1 ? 'is' : 'are'} fresh.`
  } else if (duePhrase) {
    tip = `${duePhrase}.`
  } else if (soldYesterday > 0) {
    tip =
      `Yesterday brought ${soldYesterday} order${soldYesterday === 1 ? '' : 's'} ` +
      `worth Rs ${revenueYesterdayRs} — check the inbox for today's leads.`
  } else {
    tip = 'No sales or price questions yesterday — check the inbox for new leads.'
  }

  return {
    soldYesterday,
    revenueYesterdayRs,
    mostAskedService: mostAsked,
    followUpNames,
    tip,
  }
}
