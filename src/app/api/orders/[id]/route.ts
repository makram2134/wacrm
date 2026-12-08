import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { canTransition } from '@/lib/orders/transitions';
import {
  createSupabaseDealMirrorStore,
  syncOrderDealOnStatusChange,
} from '@/lib/orders/deal-mirror';
import { isOrderStatus, type Order } from '@/lib/orders/types';

const ORDER_SELECT =
  '*, contact:contacts(id, name, phone)';

/**
 * GET /api/orders/[id] — one order, scoped to the account.
 *
 * PATCH /api/orders/[id] — change status or clear payment proof.
 * Body:
 *   { status: 'payment_done' | 'delivered' | 'cancelled',
 *     confirm_payment?: boolean }
 *   — or { clear_payment_proof: true } to detach a proof image
 *     that turned out not to be a payment (status unchanged).
 *
 * Transitions are enforced server-side (src/lib/orders/transitions):
 * order_placed -> payment_done needs payment proof OR an explicit
 * agent confirm (`confirm_payment: true`); payment_done ->
 * delivered; any open status -> cancelled. The mirrored deal moves
 * stages with the order (best-effort, logged on failure).
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const { data, error } = await supabase
      .from('orders')
      .select(ORDER_SELECT)
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (error || !data) {
      return NextResponse.json(
        { error: 'order not found' },
        { status: 404 },
      );
    }

    return NextResponse.json({ order: data as Order });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const { id } = await params;

    const body = await request.json();
    const { status, confirm_payment, clear_payment_proof } = body as {
      status?: string;
      confirm_payment?: boolean;
      clear_payment_proof?: boolean;
    };

    const { data: order, error: fetchError } = await supabase
      .from('orders')
      .select(ORDER_SELECT)
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (fetchError || !order) {
      return NextResponse.json(
        { error: 'order not found' },
        { status: 404 },
      );
    }

    // Detach a proof image that is not a payment. Status unchanged.
    if (clear_payment_proof === true) {
      const { data: cleared, error: clearError } = await supabase
        .from('orders')
        .update({
          payment_proof_message_id: null,
          payment_proof_at: null,
        })
        .eq('id', id)
        .eq('account_id', accountId)
        .select(ORDER_SELECT)
        .single();
      if (clearError || !cleared) {
        return NextResponse.json(
          { error: clearError?.message ?? 'failed to clear payment proof' },
          { status: 500 },
        );
      }
      return NextResponse.json({ order: cleared as Order });
    }

    if (!isOrderStatus(status)) {
      return NextResponse.json(
        { error: 'a valid status is required' },
        { status: 400 },
      );
    }

    const check = canTransition(order.status as Order['status'], status, {
      hasPaymentProof: order.payment_proof_message_id !== null,
      explicitConfirm: confirm_payment === true,
    });
    if (!check.ok) {
      const messages: Record<string, string> = {
        already_in_status: 'order is already in that status',
        order_is_closed: 'a delivered or cancelled order cannot change status',
        payment_proof_or_confirm_required:
          'confirming payment needs a payment proof image or an explicit agent confirm',
        invalid_transition: 'that status change is not allowed',
      };
      return NextResponse.json(
        { error: messages[check.reason ?? ''] ?? 'invalid status change' },
        { status: 400 },
      );
    }

    const { data: updated, error: updateError } = await supabase
      .from('orders')
      .update({ status })
      .eq('id', id)
      .eq('account_id', accountId)
      .select(ORDER_SELECT)
      .single();

    if (updateError || !updated) {
      return NextResponse.json(
        { error: updateError?.message ?? 'failed to update order' },
        { status: 500 },
      );
    }

    // Keep the mirrored deal on the matching pipeline stage.
    // Best-effort: a mirror failure is logged, never blocks the
    // status change itself.
    try {
      await syncOrderDealOnStatusChange(
        createSupabaseDealMirrorStore(supabase),
        { accountId, userId, order: updated as Order },
      );
    } catch (err) {
      console.error('[orders] deal sync failed (order kept):', err);
    }

    return NextResponse.json({ order: updated as Order });
  } catch (error) {
    return toErrorResponse(error);
  }
}
