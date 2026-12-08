import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  createSubscriptionsStore,
  runDueSubscriptions,
} from '@/lib/sales/subscriptions';

/**
 * GET /api/subscriptions/run-due — one cron tick of subscription
 * renewal reminders.
 *
 * Meant to be hit on a schedule (Vercel Cron / external pinger) —
 * requires a shared secret via the `x-cron-secret` header to match
 * `AUTOMATION_CRON_SECRET`, the same secret as the broadcasts /
 * automations / flows crons. Add this URL to the external pinger
 * alongside /api/follow-ups/run-due.
 *
 * Each tick reminds every active subscription renewing within 3
 * days: one 'subscription_renewal' follow-up per renewal (due at
 * next_renewal_at) and next_renewal_at advanced by interval_days.
 * It NEVER auto-creates an order — reminder + draft only; the
 * follow-up is sent by the existing follow-ups runner.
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
    const summary = await runDueSubscriptions(
      createSubscriptionsStore(supabaseAdmin())
    );
    return NextResponse.json(summary);
  } catch (err) {
    console.error('[subscriptions run-due] error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 }
    );
  }
}
