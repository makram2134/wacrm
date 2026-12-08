import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { listOverdueOrders } from '@/lib/experience/delay-alerts';

/**
 * GET /api/experience/delay-alerts — orders still open past
 * their expected delivery time (created_at + the account's
 * order_delay_hours threshold, default 48h).
 * Returns { threshold_hours, overdue: [{ order,
 * expected_delivery_at, overdue_hours }] }.
 * A missing orders/settings table reads as an empty list,
 * never a 500. In-app alert only — nothing is sent to the
 * customer by this endpoint.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const summary = await listOverdueOrders(supabase, accountId);
    return NextResponse.json(summary);
  } catch (error) {
    return toErrorResponse(error);
  }
}
