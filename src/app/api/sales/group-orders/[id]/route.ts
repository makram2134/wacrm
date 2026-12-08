import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import {
  createGroupBuyingStore,
  GROUP_BUYING_STRINGS,
} from '@/lib/sales/group-buying';

type RouteParams = { params: Promise<{ id: string }> };

/**
 * GET /api/sales/group-orders/[id] — one group order with its
 * members and member_count.
 */
export async function GET(_request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const store = createGroupBuyingStore(supabase);
    try {
      const group = await store.get(id);
      if (!group || group.account_id !== accountId) {
        return NextResponse.json(
          { error: GROUP_BUYING_STRINGS['sales.groupOrders.notFound'] },
          { status: 404 }
        );
      }
      const members = await store.listMembers(id);
      return NextResponse.json({
        group_order: { ...group, member_count: members.length },
        members,
      });
    } catch (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: GROUP_BUYING_STRINGS['sales.groupOrders.notFound'] },
          { status: 404 }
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
