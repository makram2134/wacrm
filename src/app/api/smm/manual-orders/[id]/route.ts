import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import type { ManualOrder } from '@/lib/smm/types';

const MANUAL_ORDER_SELECT =
  '*, contact:contacts(id, name, phone)';

/**
 * PATCH /api/smm/manual-orders/[id] — the owner's manual step.
 *
 * Body:
 *   { panel_order_id: "12345" }
 *     — saves the Order ID the owner copied from his SMM panel
 *       after placing the order by hand. Allowed only while the
 *       queue entry is `awaiting_order_id` (first save) or `placed`
 *       (correcting a mistyped ID). The status becomes `placed`
 *       (placed / awaiting-status) — the status runner then picks
 *       it up on the next tick.
 *   { status: "canceled" }
 *     — cancels a queue entry that has no panel order yet
 *       (`awaiting_order_id` only).
 *
 * The panel Order ID is free-form text (panels use numeric and
 * alphanumeric IDs); it is trimmed and capped at 64 chars.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const body = (await request.json()) as {
      panel_order_id?: unknown
      status?: unknown
    };

    const { data: existing, error: fetchError } = await supabase
      .from('manual_orders')
      .select('*')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (fetchError) {
      return NextResponse.json({ error: fetchError.message }, { status: 500 });
    }
    if (!existing) {
      return NextResponse.json({ error: 'manual order not found' }, { status: 404 });
    }
    const row = existing as ManualOrder;

    let patch: Record<string, unknown> | null = null;
    if (typeof body.panel_order_id === 'string') {
      const panelOrderId = body.panel_order_id.trim();
      if (panelOrderId === '' || panelOrderId.length > 64) {
        return NextResponse.json(
          { error: 'panel_order_id must be 1–64 characters' },
          { status: 400 },
        );
      }
      if (row.status !== 'awaiting_order_id' && row.status !== 'placed') {
        return NextResponse.json(
          { error: `cannot save an Order ID while status is ${row.status}` },
          { status: 409 },
        );
      }
      patch = { panel_order_id: panelOrderId, status: 'placed' };
    } else if (body.status === 'canceled') {
      if (row.status !== 'awaiting_order_id') {
        return NextResponse.json(
          { error: `cannot cancel while status is ${row.status}` },
          { status: 409 },
        );
      }
      patch = { status: 'canceled' };
    } else {
      return NextResponse.json(
        { error: 'body must include panel_order_id or status "canceled"' },
        { status: 400 },
      );
    }

    const { data, error } = await supabase
      .from('manual_orders')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('account_id', accountId)
      .select(MANUAL_ORDER_SELECT)
      .single();
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    return NextResponse.json({ order: data as ManualOrder });
  } catch (error) {
    return toErrorResponse(error);
  }
}
