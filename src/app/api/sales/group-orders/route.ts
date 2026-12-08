import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getStorePrices } from '@/lib/store-prices';
import { isMissingTableError } from '@/lib/sales/db';
import {
  createGroupBuyingStore,
  GROUP_BUYING_STRINGS,
  validateGroupOrderInput,
} from '@/lib/sales/group-buying';

/**
 * GET /api/sales/group-orders — list the account's group orders,
 * newest first, each with its member_count. A missing table
 * reads as an empty list.
 *
 * POST /api/sales/group-orders — create a group order. Body:
 *   { service_name, quantity?, unit_price_rs, threshold,
 *     discount_pct?, expires_at? }
 * The service and price are validated against the verified store
 * price list server-side; threshold must be above 1.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const store = createGroupBuyingStore(supabase);
    const group_orders = await store.list(accountId);
    return NextResponse.json({ group_orders });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'group order must be a JSON object' },
        { status: 400 }
      );
    }

    const entries = await getStorePrices();
    const validated = validateGroupOrderInput(
      body as Record<string, unknown>,
      entries
    );
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 });
    }

    const store = createGroupBuyingStore(supabase);
    try {
      const group_order = await store.create({
        account_id: accountId,
        ...validated.values,
      });
      return NextResponse.json(
        { group_order: { ...group_order, member_count: 0 } },
        { status: 201 }
      );
    } catch (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: GROUP_BUYING_STRINGS['sales.groupOrders.unavailable'] },
          { status: 500 }
        );
      }
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Unknown error' },
        { status: 500 }
      );
    }
  } catch (error) {
    return toErrorResponse(error);
  }
}
