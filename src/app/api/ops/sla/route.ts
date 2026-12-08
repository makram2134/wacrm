import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getSlaBreaches } from '@/lib/ops/sla';

/**
 * GET /api/ops/sla — first-response SLA breach list for the
 * account's open chats. Agent+.
 *
 * Returns { target_minutes, breaches[] } where each breach is
 * { conversation_id, contact_id, contact_name,
 *   first_customer_message_at, first_response_at,
 *   waited_minutes, target_minutes, state } with state
 * 'waiting' (still no reply) or 'answered_late' (reply came
 * after the target). Read-only — it never writes or sends.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const summary = await getSlaBreaches(supabase, accountId);
    return NextResponse.json(summary);
  } catch (error) {
    return toErrorResponse(error);
  }
}
