import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  createSupabaseRefundsStore,
  REFUND_MANUAL_NOTE,
} from '@/lib/orders/refunds';

/**
 * POST /api/orders/[id]/refund — request a refund on an order.
 * Body: { amount_rs: number, reason?: string }
 * Creates a 'requested' refund. Agent role.
 *
 * PATCH /api/orders/[id]/refund — decide a refund.
 * Body: { refund_id: string, status: 'approved' | 'rejected' }
 * Sets status + decided_at + decided_by.
 *
 * RECORD-KEEPING ONLY: approving a refund does NOT move money —
 * there is no payment rail connected. The agent sends the money
 * back manually (JazzCash / Easypaisa); the response `note` says so.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const { data: order, error: fetchError } = await supabase
      .from('orders')
      .select('id, contact_id')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (fetchError || !order) {
      return NextResponse.json({ error: 'order not found' }, { status: 404 });
    }

    const body = await request.json();
    const { amount_rs, reason } = body as {
      amount_rs?: unknown;
      reason?: unknown;
    };

    if (typeof amount_rs !== 'number') {
      return NextResponse.json(
        { error: 'a valid refund amount is required' },
        { status: 400 }
      );
    }

    const store = createSupabaseRefundsStore(supabase);
    try {
      const refund = await store.createRefund({
        accountId,
        orderId: id,
        contactId: order.contact_id as string,
        amountRs: amount_rs,
        reason: typeof reason === 'string' ? reason : null,
      });
      return NextResponse.json(
        { refund, note: REFUND_MANUAL_NOTE },
        { status: 201 }
      );
    } catch (err) {
      return NextResponse.json(
        {
          error: err instanceof Error ? err.message : 'failed to create refund',
        },
        { status: 400 }
      );
    }
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const { id } = await params;

    const { data: order, error: fetchError } = await supabase
      .from('orders')
      .select('id')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (fetchError || !order) {
      return NextResponse.json({ error: 'order not found' }, { status: 404 });
    }

    const body = await request.json();
    const { refund_id, status } = body as {
      refund_id?: unknown;
      status?: unknown;
    };

    if (status !== 'approved' && status !== 'rejected') {
      return NextResponse.json(
        { error: 'status must be approved or rejected' },
        { status: 400 }
      );
    }
    if (typeof refund_id !== 'string' || !refund_id.trim()) {
      return NextResponse.json(
        { error: 'refund_id is required' },
        { status: 400 }
      );
    }

    const store = createSupabaseRefundsStore(supabase);
    const refunds = await store.listRefundsForOrder(id);
    const refund = refunds.find((r) => r.id === refund_id);
    if (!refund) {
      return NextResponse.json({ error: 'refund not found' }, { status: 404 });
    }
    if (refund.status !== 'requested') {
      return NextResponse.json(
        { error: 'this refund has already been decided' },
        { status: 400 }
      );
    }

    try {
      const decided = await store.decideRefund(refund_id, status, userId);
      return NextResponse.json({ refund: decided, note: REFUND_MANUAL_NOTE });
    } catch (err) {
      return NextResponse.json(
        {
          error: err instanceof Error ? err.message : 'failed to decide refund',
        },
        { status: 400 }
      );
    }
  } catch (error) {
    return toErrorResponse(error);
  }
}
