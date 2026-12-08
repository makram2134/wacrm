import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isManualOrderStatus, type ManualOrder } from '@/lib/smm/types';
import { isMissingTableError } from '@/lib/sales/db';

const MANUAL_ORDER_SELECT =
  '*, contact:contacts(id, name, phone)';

/**
 * GET /api/smm/manual-orders — list the account's manual-order
 * queue, newest first. Query: ?status=<manual order status>
 *        ?limit=<n> (default 50, max 200).
 *
 * A missing `manual_orders` table (migration not yet applied)
 * returns an empty list, never a 500 — the page renders its
 * empty state until the migration lands.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const url = new URL(request.url);
    const status = url.searchParams.get('status');
    const limit = Math.min(
      Math.max(Number.parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 1),
      200,
    );

    if (status !== null && !isManualOrderStatus(status)) {
      return NextResponse.json(
        { error: 'invalid status filter' },
        { status: 400 },
      );
    }

    let query = supabase
      .from('manual_orders')
      .select(MANUAL_ORDER_SELECT)
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (status) query = query.eq('status', status);

    const { data, error } = await query;
    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ orders: [] as ManualOrder[] });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ orders: (data ?? []) as ManualOrder[] });
  } catch (error) {
    return toErrorResponse(error);
  }
}
