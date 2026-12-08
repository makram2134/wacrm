import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { engineSendText } from '@/lib/flows/meta-send'
import { createFollowUpsDb } from '@/lib/follow-ups/supabase-adapter'
import { runFollowUps } from '@/lib/follow-ups/runner'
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
    return NextResponse.json(summary)
  } catch (err) {
    console.error('[follow-ups run-due] error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 },
    )
  }
}
