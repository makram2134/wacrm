import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import { getStorePrices } from '@/lib/store-prices';
import { resolveOrderPricing } from '@/lib/orders/pricing';
import type { VoiceOrderItem } from '@/lib/experience/voice-ordering';

/**
 * POST /api/experience/order-drafts/[id]/confirm — the agent
 * confirms a voice-order draft, turning it into real order(s).
 *
 * This is the ONLY path from a voice note to a real order, and it
 * is always an explicit agent action. Pricing is re-resolved
 * here from the verified store list (never trusted from the
 * draft's estimated totals); a service that left the price list
 * fails with 400, and an already-open order for the same service
 * + contact fails with 409 `duplicate_open_order`, exactly like
 * POST /api/orders. The draft flips to `confirmed` only after
 * every item inserted successfully.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const { id } = await params;

    const { data: draft, error: readError } = await supabase
      .from('order_drafts')
      .select('*')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (readError) {
      if (isMissingTableError(readError)) {
        return NextResponse.json(
          { error: 'order drafts are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: readError.message }, { status: 500 });
    }
    if (!draft) {
      return NextResponse.json(
        { error: 'order draft not found' },
        { status: 404 },
      );
    }
    if (draft.status !== 'draft') {
      return NextResponse.json(
        { error: `order draft is already ${draft.status}` },
        { status: 409 },
      );
    }

    const items = (draft.items ?? []) as VoiceOrderItem[];
    if (!Array.isArray(items) || items.length === 0) {
      return NextResponse.json(
        { error: 'order draft has no items' },
        { status: 400 },
      );
    }

    const entries = await getStorePrices();
    const createdOrders: unknown[] = [];

    for (const item of items) {
      const resolved = resolveOrderPricing(entries, {
        service_name: item.service_name,
        quantity: item.quantity,
        unit_price_rs: item.unit_price_rs,
      });
      if ('error' in resolved) {
        const messages: Record<string, string> = {
          invalid_quantity: 'quantity must be a whole number from 1 to 999',
          unknown_service: 'service is not in the verified store price list',
          unit_price_required:
            'this service has several verified prices — pick one',
          invalid_unit_price:
            'unit price is not a verified price for this service',
        };
        return NextResponse.json(
          {
            error: messages[resolved.error] ?? 'invalid order',
            service_name: item.service_name,
          },
          { status: 400 },
        );
      }

      // Never duplicate an open order for the same service +
      // contact (same rule as POST /api/orders).
      const { data: openOrder, error: openError } = await supabase
        .from('orders')
        .select('id')
        .eq('account_id', accountId)
        .eq('contact_id', draft.contact_id)
        .eq('service_name', resolved.serviceName)
        .in('status', ['order_placed', 'payment_done'])
        .limit(1)
        .maybeSingle();
      if (openError) {
        return NextResponse.json({ error: openError.message }, { status: 500 });
      }
      if (openOrder) {
        return NextResponse.json(
          { error: 'duplicate_open_order', service_name: resolved.serviceName },
          { status: 409 },
        );
      }

      const { data: order, error: insertError } = await supabase
        .from('orders')
        .insert({
          account_id: accountId,
          user_id: userId,
          contact_id: draft.contact_id,
          conversation_id: draft.conversation_id ?? null,
          service_name: resolved.serviceName,
          service_category: resolved.serviceCategory,
          quantity: resolved.quantity,
          unit_price_rs: resolved.unitPriceRs,
          total_rs: resolved.totalRs,
          status: 'order_placed',
          discount_rs: 0,
          discount_reason: null,
          promo_code: null,
          bundle_id: null,
        })
        .select('*, contact:contacts(id, name, phone)')
        .single();
      if (insertError || !order) {
        return NextResponse.json(
          { error: insertError?.message ?? 'failed to create order' },
          { status: 500 },
        );
      }
      createdOrders.push(order);
    }

    const { data: updated, error: updateError } = await supabase
      .from('order_drafts')
      .update({ status: 'confirmed' })
      .eq('id', id)
      .eq('account_id', accountId)
      .select('*')
      .single();
    if (updateError) {
      // Orders exist but the draft did not flip — report loudly
      // rather than pretending the confirm finished cleanly.
      console.error(
        '[order-drafts] confirm created orders but the draft did not flip:',
        updateError,
      );
      return NextResponse.json(
        { error: 'orders created but the draft could not be marked confirmed' },
        { status: 500 },
      );
    }

    return NextResponse.json({ draft: updated, orders: createdOrders });
  } catch (error) {
    return toErrorResponse(error);
  }
}
