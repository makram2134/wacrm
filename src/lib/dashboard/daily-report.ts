import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Daily report (feature 8): yesterday's stats for the dashboard.
 *
 * In-app card only — nothing is sent on WhatsApp and there is no cron
 * job. Stats are computed live on load for "yesterday", the previous
 * calendar day in Asia/Karachi.
 *
 * Definitions (all honest, no invented values):
 *
 * - New leads: conversations whose `created_at` falls inside the
 *   yesterday window. Count only.
 * - Orders placed: rows in the `orders` table (migration 069) whose
 *   `created_at` falls inside the yesterday window, excluding
 *   `status = 'cancelled'` — a cancelled order was placed and then
 *   undone, so it is neither a live order nor revenue. The total is
 *   the SUM of the stored `total_rs` column only
 *   (`unit_price_rs * quantity`, computed server-side from the
 *   verified store price list); nothing is priced or estimated here.
 *   `total_rs` is rupees by schema, so the total is always formatted
 *   as PKR (see the card), never in the account's display currency.
 * - Unreplied chats: CURRENT state, not yesterday-scoped — a chat
 *   that is still waiting for a reply right now. This mirrors the
 *   dashboard overview RPC's `awaiting` definition (migration 059),
 *   which is the repo's canonical "waiting for a reply" rule:
 *     status <> 'closed'
 *     AND last_inbound_at IS NOT NULL
 *     AND (last_reply_at IS NULL OR last_reply_at < last_inbound_at)
 *   `last_inbound_at` / `last_reply_at` are maintained by the
 *   `track_conversation_message_times()` trigger: a customer message
 *   stamps the inbound time; an agent message — or an AI-generated
 *   (bot) message that did not fail — stamps the reply time. So a
 *   conversation counts as unreplied exactly when its latest message
 *   is from the customer with no agent/bot reply since. This is
 *   deliberately NOT `unread_count > 0`: that counter resets to 0 as
 *   soon as an agent OPENS the chat, so a read-but-unanswered chat
 *   would be missed.
 *
 * Account scoping: like the other client-side dashboard loaders
 * (`loadActivity`), queries rely on Supabase Row Level Security
 * (`is_account_member`) — no account id is passed from the client.
 */

/** The report is always for the Asia/Karachi calendar day. */
export const REPORT_TIME_ZONE = 'Asia/Karachi'

/** Upper bound for the unreplied scan (most recently active first). */
export const UNREPLIED_SCAN_LIMIT = 1000

export interface DayWindow {
  /** Inclusive start of yesterday (UTC ISO string). */
  start: string
  /** Exclusive end of yesterday = start of today (UTC ISO string). */
  end: string
  /** Yesterday's calendar date in the report time zone. */
  year: number
  month: number
  day: number
}

export interface DailyReport {
  windowStart: string
  windowEnd: string
  /** Yesterday's calendar date in the report time zone. */
  date: { year: number; month: number; day: number }
  /** Conversations created yesterday. */
  newLeads: number
  /** Non-cancelled orders created yesterday. */
  ordersPlaced: number
  /** Sum of stored `total_rs` over those orders (rupees). */
  ordersTotalRs: number
  /** Open conversations still waiting for a reply (current state). */
  unreplied: number
}

function dateParts(value: Date, timeZone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(value)
  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value ?? 0)
  return { year: get('year'), month: get('month'), day: get('day') }
}

/** Offset of `timeZone` behind UTC at `date`, in milliseconds. */
function timeZoneOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date)
  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value ?? 0)
  // Wall-clock time in the zone, read as if it were UTC.
  const wallAsUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  )
  return wallAsUtc - date.getTime()
}

/**
 * Convert a wall-clock time in `timeZone` to a UTC instant. The offset
 * depends on the instant, so iterate twice to settle across DST
 * transitions (Asia/Karachi has no DST, but the function takes any
 * zone so the behaviour stays correct if the zone ever changes).
 */
function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute)
  let utcMs = wallAsUtc - timeZoneOffsetMs(new Date(wallAsUtc), timeZone)
  utcMs = wallAsUtc - timeZoneOffsetMs(new Date(utcMs), timeZone)
  return new Date(utcMs)
}

/**
 * The calendar day before `now`'s date in `timeZone`, as a
 * half-open [start, end) UTC window. Calendar-day based, so a
 * DST-shortened/lengthened day yields a 23h/25h window, not 24h.
 */
export function yesterdayWindow(now: Date = new Date(), timeZone: string = REPORT_TIME_ZONE): DayWindow {
  const today = dateParts(now, timeZone)
  const todayStart = zonedTimeToUtc(today.year, today.month, today.day, 0, 0, timeZone)
  // Step back one calendar day from today's date (not 24 hours).
  const y = new Date(Date.UTC(today.year, today.month - 1, today.day))
  y.setUTCDate(y.getUTCDate() - 1)
  const yesterday = { year: y.getUTCFullYear(), month: y.getUTCMonth() + 1, day: y.getUTCDate() }
  const start = zonedTimeToUtc(yesterday.year, yesterday.month, yesterday.day, 0, 0, timeZone)
  return {
    start: start.toISOString(),
    end: todayStart.toISOString(),
    ...yesterday,
  }
}

/** Count rows whose `created_at` falls in [start, end). Bad timestamps are ignored. */
export function countInWindow(
  rows: Array<{ created_at: string }>,
  start: string,
  end: string,
): number {
  const from = Date.parse(start)
  const to = Date.parse(end)
  let count = 0
  for (const row of rows) {
    const t = Date.parse(row.created_at)
    if (Number.isNaN(t)) continue
    if (t >= from && t < to) count += 1
  }
  return count
}

export interface UnrepliedRow {
  status: string
  last_inbound_at: string | null
  last_reply_at: string | null
}

/**
 * The canonical unreplied rule (see the module docblock): open, has
 * inbound mail, and no agent/bot reply at or after the latest inbound
 * message. A reply stamped at exactly the same instant as the latest
 * inbound message counts as a reply, matching the overview RPC
 * (`last_reply_at < last_inbound_at` is the unreplied case).
 */
export function countUnreplied(rows: UnrepliedRow[]): number {
  let count = 0
  for (const row of rows) {
    if (row.status === 'closed') continue
    if (row.last_inbound_at == null) continue
    if (row.last_reply_at == null) {
      count += 1
    } else if (Date.parse(row.last_reply_at) < Date.parse(row.last_inbound_at)) {
      count += 1
    }
  }
  return count
}

export interface OrderRow {
  status: string
  /** NUMERIC comes back as a number (or, defensively, a string). */
  total_rs: number | string | null
}

/**
 * Orders placed: non-cancelled rows only (see the module docblock).
 * The total sums the stored `total_rs` column and nothing else.
 */
export function summarizeOrders(rows: OrderRow[]): { count: number; totalRs: number } {
  let count = 0
  let totalRs = 0
  for (const row of rows) {
    if (row.status === 'cancelled') continue
    count += 1
    const amount = Number(row.total_rs)
    if (Number.isFinite(amount)) totalRs += amount
  }
  return { count, totalRs }
}

interface UnrepliedQueryRow {
  id: string
  status: string
  last_inbound_at: string | null
  last_reply_at: string | null
}

/**
 * Load yesterday's report. Client-side Supabase queries, like
 * `loadActivity` in queries.ts; RLS scopes rows to the account.
 * The unreplied scan covers the most recently inbound-active open
 * conversations first (`UNREPLIED_SCAN_LIMIT`); an account with more
 * open awaiting chats than that would undercount.
 */
export async function loadDailyReport(
  db: SupabaseClient,
  now: Date = new Date(),
): Promise<DailyReport> {
  const window = yesterdayWindow(now, REPORT_TIME_ZONE)

  const [leads, orders, awaiting] = await Promise.all([
    db
      .from('conversations')
      .select('id', { count: 'exact', head: true })
      .gte('created_at', window.start)
      .lt('created_at', window.end),
    db
      .from('orders')
      .select('id, total_rs, status')
      .gte('created_at', window.start)
      .lt('created_at', window.end),
    db
      .from('conversations')
      .select('id, status, last_inbound_at, last_reply_at')
      .neq('status', 'closed')
      .not('last_inbound_at', 'is', null)
      .order('last_inbound_at', { ascending: false })
      .limit(UNREPLIED_SCAN_LIMIT),
  ])

  if (leads.error) throw leads.error
  if (orders.error) throw orders.error
  if (awaiting.error) throw awaiting.error

  const orderSummary = summarizeOrders((orders.data ?? []) as OrderRow[])
  return {
    windowStart: window.start,
    windowEnd: window.end,
    date: { year: window.year, month: window.month, day: window.day },
    newLeads: leads.count ?? 0,
    ordersPlaced: orderSummary.count,
    ordersTotalRs: orderSummary.totalRs,
    unreplied: countUnreplied((awaiting.data ?? []) as UnrepliedQueryRow[]),
  }
}
