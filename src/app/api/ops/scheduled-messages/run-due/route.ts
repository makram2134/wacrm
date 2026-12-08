/**
 * GET /api/ops/scheduled-messages/run-due — one cron tick of
 * per-chat scheduled messages.
 *
 * Meant to be hit on a schedule (Vercel Cron / external pinger) —
 * requires a shared secret via the `x-cron-secret` header to match
 * `AUTOMATION_CRON_SECRET`, the same secret as the follow-ups /
 * broadcasts / automations / flows crons. ADD THIS URL TO THE
 * EXTERNAL PINGER alongside /api/follow-ups/run-due,
 * /api/broadcasts/run-due, /api/automations/cron and
 * /api/flows/cron (the pinger already pings /api/follow-ups/run-due
 * every 5 min — add this one on the same cadence).
 *
 * Each tick processes due drafts (scheduled_at <= now, budget 50):
 * sends inside the 24h customer-service window via the Flows
 * engine's `engineSendText`, leaves window-expired rows as `draft`
 * (queued — never free-form text outside the window), cancels for
 * blocked contacts, marks send errors `failed`, and NEVER sends or
 * reclassifies a payment-confirmation body (skipped, left draft).
 */
import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

import { engineSendText } from '@/lib/flows/meta-send';
import {
  createScheduledMessagesDb,
  processDueScheduledMessages,
} from '@/lib/ops/scheduled-messages';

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
    const summary = await processDueScheduledMessages(
      createScheduledMessagesDb(),
      (args) => engineSendText(args),
    );
    return NextResponse.json(summary);
  } catch (err) {
    console.error('[scheduled-messages run-due] error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 },
    );
  }
}
