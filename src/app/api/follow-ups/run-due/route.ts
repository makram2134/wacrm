import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import {
  createSupabaseDispatchWatchdogDb,
  runDispatchWatchdog,
} from '@/lib/ai/dispatch-watchdog'
import { engineSendText } from '@/lib/flows/meta-send'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { createFollowUpsDb } from '@/lib/follow-ups/supabase-adapter'
import { runFollowUps } from '@/lib/follow-ups/runner'
import { scheduleSalesFollowUps } from '@/lib/sales/recovery'
import { getStorePrices } from '@/lib/store-prices'

/**
 * GET /api/follow-ups/run-due — one cron tick of auto follow-ups.
 *
 * Meant to be hit on a schedule (Vercel Cron / external pinger) —
 * requires a shared secret via the `x-cron-secret` header to match
 * `AUTOMATION_CRON_SECRET`, the same secret as the broadcasts /
 * automations / flows crons. Add this URL to the external pinger
 * alongside /api/broadcasts/run-due, /api/automations/cron and
 * /api/flows/cron.
 *
 * Each tick (a) schedules follow-ups for recent customer price
 * questions and (b) processes due ones: sends inside the 24h
 * customer-service window, queues outside it — never free-form
 * text outside the window, never a silent failure. Only the
 * hello_world template is approved and it is useless as a reminder,
 * so `queued` is the expected common outcome until the owner
 * approves a follow-up template. Budgeted (50 per phase per tick).
 * Smart sequences (Feature 5) run first inside runFollowUps:
 * details-sent silence → 10m/5m/30m cadence, busy/pay-later
 * promise → 6h/24h cadence, one sequence per conversation per 7
 * days, and a customer reply cancels the pending step.
 * Sales follow-ups (abandoned orders + post-delivery upsells,
 * src/lib/sales/recovery.ts) are scheduled after (a)+(b) and sent
 * by a later tick's (b) — same sender, same window rules.
 */
export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  const supplied = request.headers.get('x-cron-secret') ?? ''
  const suppliedBuf = Buffer.from(supplied)
  const expectedBuf = Buffer.from(expected)
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const entries = await getStorePrices()
    const summary = await runFollowUps(
      createFollowUpsDb(),
      entries,
      (args) => engineSendText(args),
    )
    // Sales follow-ups ride the same tick, after the price-question
    // phases: abandoned orders + post-delivery upsells are
    // SCHEDULED here; they are SENT by the next tick's
    // processDueFollowUps (same sender, same window rules). A
    // sales-scheduling failure must never fail the whole tick —
    // the price-question summary above already ran.
    let sales = { abandonedScheduled: 0, upsellScheduled: 0 }
    try {
      sales = await scheduleSalesFollowUps(createFollowUpsDb(), entries)
    } catch (err) {
      console.error('[follow-ups run-due] sales scheduling failed (continuing):', err)
    }
    // Dispatch watchdog (AI-no-reply safety net, 2026-12-10): finds
    // recent customer messages in AI-ON chats whose dispatch never
    // reached the model and re-dispatches them. Runs last, in its
    // own try/catch — a watchdog failure must never fail the tick,
    // and the follow-up summary above already ran.
    let watchdog = { checked: 0, redispatched: 0, fallbackSent: 0, skipped: 0 }
    try {
      watchdog = await runDispatchWatchdog(
        createSupabaseDispatchWatchdogDb(supabaseAdmin()),
        { fallbackDb: supabaseAdmin() },
      )
    } catch (err) {
      console.error('[follow-ups run-due] dispatch watchdog failed (continuing):', err)
    }
    return NextResponse.json({
      ...summary,
      salesScheduled: sales.abandonedScheduled + sales.upsellScheduled,
      abandonedScheduled: sales.abandonedScheduled,
      upsellScheduled: sales.upsellScheduled,
      watchdog,
    })
  } catch (err) {
    console.error('[follow-ups run-due] error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 },
    )
  }
}
