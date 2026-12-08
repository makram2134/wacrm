import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/flows/admin-client';
import { runAutoClose } from '@/lib/ops/auto-close';

/**
 * GET /api/ops/auto-close/run-due — one cron tick of auto-close
 * + archive.
 *
 * Meant to be hit on a schedule (Vercel Cron / external pinger)
 * — requires a shared secret via the `x-cron-secret` header to
 * match `AUTOMATION_CRON_SECRET`, the same secret as the
 * follow-ups / broadcasts / automations / flows crons. Add this
 * URL to the external pinger alongside
 * /api/follow-ups/run-due, /api/broadcasts/run-due,
 * /api/automations/cron and /api/flows/cron.
 *
 * Each tick closes (status -> 'closed', archived_at stamped)
 * every open/pending chat per account whose last activity is
 * older than that account's auto_close_days (default 30),
 * capped at 500 chats per account per tick. It never sends a
 * message and never touches payment-confirmation handling — it
 * only closes inactive chats.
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
    const admin = supabaseAdmin();
    const { data, error } = await admin.from('accounts').select('id');
    if (error) throw new Error(error.message);
    const accountIds = ((data ?? []) as Array<{ id: string }>).map((a) => a.id);

    const perAccount: Array<{
      account_id: string;
      closed: number;
      auto_close_days: number;
      error?: string;
    }> = [];
    let closedTotal = 0;
    for (const accountId of accountIds) {
      try {
        const result = await runAutoClose(admin, accountId);
        closedTotal += result.closed;
        perAccount.push({
          account_id: accountId,
          closed: result.closed,
          auto_close_days: result.auto_close_days,
        });
      } catch (err) {
        // One account's failure must never fail the whole tick.
        console.error('[ops auto-close] account failed:', accountId, err);
        perAccount.push({
          account_id: accountId,
          closed: 0,
          auto_close_days: 30,
          error: err instanceof Error ? err.message : 'Unknown error',
        });
      }
    }
    return NextResponse.json({
      accounts: accountIds.length,
      closed_total: closedTotal,
      per_account: perAccount,
    });
  } catch (err) {
    console.error('[ops auto-close] error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 }
    );
  }
}
