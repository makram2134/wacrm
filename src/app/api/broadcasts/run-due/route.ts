import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { runDueScheduledBroadcasts } from '@/lib/broadcasts/run-scheduled';
import { runDueRecurringBroadcasts } from '@/lib/marketing/recurring';

/**
 * Drain due scheduled broadcasts. Meant to be hit on a schedule
 * (Vercel Cron / external pinger) — requires a shared secret via
 * the `x-cron-secret` header to match `AUTOMATION_CRON_SECRET`,
 * the same secret as the automations/flows crons.
 *
 * Each invocation is budgeted (50 s / 200 recipients); a large
 * campaign spans several ticks and `continued: true` says work
 * remains. A broadcast whose lease lapsed mid-send is resumed
 * here too, so a stalled tab never strands a campaign.
 */
export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET;
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 });
  }
  const supplied = request.headers.get('x-cron-secret') ?? '';
  const suppliedBuf = Buffer.from(supplied);
  const expectedBuf = Buffer.from(expected);
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    // Recurring offers first: due rows materialise into `scheduled`
    // broadcasts, which the scheduled run below then sends. A
    // recurring failure must never block the scheduled run, so it is
    // contained and reported instead of thrown.
    let recurring: Awaited<ReturnType<typeof runDueRecurringBroadcasts>> & {
      error?: string;
    };
    try {
      recurring = await runDueRecurringBroadcasts();
    } catch (err) {
      console.error('[broadcast run-due] recurring error:', err);
      recurring = {
        processed: 0,
        created: 0,
        skipped: [],
        error: err instanceof Error ? err.message : 'Unknown error',
      };
    }
    const summary = await runDueScheduledBroadcasts();
    return NextResponse.json({ ...summary, recurring });
  } catch (err) {
    console.error('[broadcast run-due] error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 }
    );
  }
}
