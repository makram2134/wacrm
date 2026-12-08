/**
 * GET /api/marketing/sales-coach — yesterday's sales coach
 * (feature 15). In-app dashboard data only: nothing is sent on
 * WhatsApp and there is no cron job, same as the daily report.
 *
 * Yesterday = the previous Asia/Karachi calendar day (same window
 * as the daily report). Most-asked service comes from follow_ups
 * price-question rows; due follow-ups are pending/queued rows whose
 * `scheduled_for` is at or before now, with contact names.
 *
 * Fail-open: a missing orders/follow_ups table (or the pre-074
 * follow_ups columns) yields the empty-input coach, never a 500.
 * The tip is rule-derived from the data (see
 * src/lib/marketing/sales-coach.ts), never LLM-generated.
 */
import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { isMissingColumnError, isMissingTableError } from '@/lib/sales/db'
import { yesterdayWindow } from '@/lib/dashboard/daily-report'
import {
  buildSalesCoach,
  type DueFollowUpRow,
  type PriceQuestionRow,
  type YesterdayOrderRow,
} from '@/lib/marketing/sales-coach'

const FOLLOW_UP_SCAN_LIMIT = 500

interface FollowUpRow {
  service_name: string | null
  kind?: string | null
  scheduled_for: string
  status: string
  contact: { name: string | null; phone: string } | null
}

const FOLLOW_UP_COLUMNS =
  'service_name, kind, scheduled_for, status, contact:contacts(name, phone)'
const FOLLOW_UP_COLUMNS_LEGACY =
  'service_name, scheduled_for, status, contact:contacts(name, phone)'

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent')
    const window = yesterdayWindow()
    const nowIso = new Date().toISOString()

    const { data: orderRows, error: orderError } = await supabase
      .from('orders')
      .select('service_name, total_rs, status')
      .eq('account_id', accountId)
      .gte('created_at', window.start)
      .lt('created_at', window.end)
    const yesterdayOrders: YesterdayOrderRow[] =
      orderError || !orderRows
        ? []
        : (orderRows as YesterdayOrderRow[])

    // Price questions + due follow-ups. Migration 074 adds `kind`;
    // until it is applied, selecting it fails — fall back to the
    // legacy column list (pre-074 rows are all price questions).
    let followUpRows: FollowUpRow[] = []
    const first = await supabase
      .from('follow_ups')
      .select(FOLLOW_UP_COLUMNS)
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(FOLLOW_UP_SCAN_LIMIT)
    if (first.error) {
      if (isMissingTableError(first.error)) {
        followUpRows = []
      } else if (
        // PGRST204 = PostgREST "column not in schema cache" (the
        // follow-ups adapter treats this as a missing column too).
        first.error.code === 'PGRST204' ||
        isMissingColumnError(first.error)
      ) {
        const legacy = await supabase
          .from('follow_ups')
          .select(FOLLOW_UP_COLUMNS_LEGACY)
          .eq('account_id', accountId)
          .order('created_at', { ascending: false })
          .limit(FOLLOW_UP_SCAN_LIMIT)
        followUpRows = legacy.error ? [] : ((legacy.data ?? []) as unknown as FollowUpRow[])
      } else {
        return NextResponse.json({ error: first.error.message }, { status: 500 })
      }
    } else {
      followUpRows = (first.data ?? []) as unknown as FollowUpRow[]
    }

    const priceQuestions: PriceQuestionRow[] = []
    const dueFollowUps: DueFollowUpRow[] = []
    for (const row of followUpRows) {
      // kind null (pre-074) counts as a price question, matching the
      // follow-up runner's rule; other kinds are not price questions.
      const isPriceQuestion = row.kind === undefined || row.kind === null || row.kind === 'price_question'
      if (isPriceQuestion && row.service_name) {
        priceQuestions.push({ service_name: row.service_name })
      }
      if (
        (row.status === 'pending' || row.status === 'queued') &&
        row.scheduled_for &&
        row.scheduled_for <= nowIso
      ) {
        dueFollowUps.push({
          name: row.contact?.name ?? null,
          phone: row.contact?.phone ?? null,
          service_name: row.service_name,
        })
      }
    }

    const coach = buildSalesCoach({ yesterdayOrders, priceQuestions, dueFollowUps })
    return NextResponse.json({
      ...coach,
      windowStart: window.start,
      windowEnd: window.end,
      date: window,
    })
  } catch (error) {
    return toErrorResponse(error)
  }
}
