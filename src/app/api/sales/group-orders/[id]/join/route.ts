import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import {
  createGroupBuyingStore,
  GROUP_BUYING_STRINGS,
  joinGroupOrder,
} from '@/lib/sales/group-buying';

type RouteParams = { params: Promise<{ id: string }> };

/**
 * POST /api/sales/group-orders/[id]/join — join a group order.
 * Body: { contact_id }.
 *
 * Below the threshold the join just counts. At the threshold
 * the group completes: a GROUP- promo code is created and every
 * member gets a 'group_buy_ready' follow-up with the code. No
 * order is created for any member — the code is the discount.
 */
export async function POST(request: Request, { params }: RouteParams) {
  try {
    const { supabase } = await requireRole('agent');
    const { id } = await params;

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'join must be a JSON object' },
        { status: 400 }
      );
    }
    const contactId =
      typeof body.contact_id === 'string' ? body.contact_id.trim() : '';
    if (!contactId) {
      return NextResponse.json(
        { error: GROUP_BUYING_STRINGS['sales.groupOrders.contactRequired'] },
        { status: 400 }
      );
    }

    const store = createGroupBuyingStore(supabase);
    try {
      const result = await joinGroupOrder(store, {
        groupOrderId: id,
        contactId,
      });
      if (!result.ok) {
        const status = result.reason === 'not_found' ? 404 : 409;
        const message =
          result.reason === 'not_found'
            ? GROUP_BUYING_STRINGS['sales.groupOrders.notFound']
            : result.reason === 'not_open'
              ? GROUP_BUYING_STRINGS['sales.groupOrders.notOpen']
              : result.reason === 'expired'
                ? GROUP_BUYING_STRINGS['sales.groupOrders.expired']
                : GROUP_BUYING_STRINGS['sales.groupOrders.alreadyJoined'];
        return NextResponse.json({ error: message }, { status });
      }
      const group = await store.get(id);
      return NextResponse.json({
        group_order: group
          ? { ...group, member_count: result.memberCount }
          : null,
        joined: true,
        completed: result.completed,
        member_count: result.memberCount,
        promo_code: result.completed ? result.promoCode : null,
        notified: result.completed ? result.notified : 0,
        skipped: result.completed ? result.skipped : 0,
      });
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
