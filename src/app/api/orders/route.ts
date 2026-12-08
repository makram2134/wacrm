import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getStorePrices } from '@/lib/store-prices';
import { resolveOrderPricing } from '@/lib/orders/pricing';
import {
  createSupabaseDealMirrorStore,
  mirrorOrderToDeal,
} from '@/lib/orders/deal-mirror';
import { isOrderStatus, type Order } from '@/lib/orders/types';

const ORDER_SELECT =
  '*, contact:contacts(id, name, phone)';

/**
 * GET /api/orders — list the account's orders, newest first.
 * Query: ?status=order_placed|payment_done|delivered|cancelled
 *        ?contact_id=<uuid> ?conversation_id=<uuid> ?limit=<n>
 *
 * POST /api/orders — create an order. Body:
 *   { contact_id, conversation_id?, service_name,
 *     service_category?, quantity?, unit_price_rs? }
 * The service + quantity are validated against the verified store
 * price list server-side and the total is computed here — a
 * client-supplied total is never read.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const url = new URL(request.url);
    const status = url.searchParams.get('status');
    const contactId = url.searchParams.get('contact_id');
    const conversationId = url.searchParams.get('conversation_id');
    const limit = Math.min(
      Math.max(Number.parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 1),
      200,
    );

    if (status !== null && !isOrderStatus(status)) {
      return NextResponse.json(
        { error: 'invalid status filter' },
        { status: 400 },
      );
    }

    let query = supabase
      .from('orders')
      .select(ORDER_SELECT)
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (status) query = query.eq('status', status);
    if (contactId) query = query.eq('contact_id', contactId);
    if (conversationId) query = query.eq('conversation_id', conversationId);

    const { data, error } = await query;
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ orders: (data ?? []) as Order[] });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const body = await request.json();
    const {
      contact_id,
      conversation_id,
      service_name,
      service_category,
      quantity,
      unit_price_rs,
    } = body as {
      contact_id?: string;
      conversation_id?: string | null;
      service_name?: string;
      service_category?: string | null;
      quantity?: number;
      unit_price_rs?: number;
    };

    if (!contact_id || typeof service_name !== 'string' || !service_name.trim()) {
      return NextResponse.json(
        { error: 'contact_id and service_name are required' },
        { status: 400 },
      );
    }

    // Contact must belong to this account.
    const { data: contact, error: contactError } = await supabase
      .from('contacts')
      .select('id')
      .eq('id', contact_id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (contactError || !contact) {
      return NextResponse.json(
        { error: 'contact not found' },
        { status: 404 },
      );
    }

    // Conversation, when given, must belong to this account too.
    if (conversation_id) {
      const { data: conversation, error: convError } = await supabase
        .from('conversations')
        .select('id')
        .eq('id', conversation_id)
        .eq('account_id', accountId)
        .maybeSingle();
      if (convError || !conversation) {
        return NextResponse.json(
          { error: 'conversation not found' },
          { status: 404 },
        );
      }
    }

    // Prices come from the verified store list only — never from the
    // client, never invented. The total is computed here.
    const entries = await getStorePrices();
    const resolved = resolveOrderPricing(entries, {
      service_name,
      quantity,
      unit_price_rs,
    });
    if ('error' in resolved) {
      const messages: Record<string, string> = {
        invalid_quantity: 'quantity must be a whole number from 1 to 999',
        unknown_service: 'service is not in the verified store price list',
        unit_price_required:
          'this service has several verified prices — pick one',
        invalid_unit_price: 'unit price is not a verified price for this service',
      };
      return NextResponse.json(
        { error: messages[resolved.error] ?? 'invalid order' },
        { status: 400 },
      );
    }

    const { data: order, error: insertError } = await supabase
      .from('orders')
      .insert({
        account_id: accountId,
        user_id: userId,
        contact_id,
        conversation_id: conversation_id ?? null,
        service_name: resolved.serviceName,
        service_category:
          service_category ?? resolved.serviceCategory,
        quantity: resolved.quantity,
        unit_price_rs: resolved.unitPriceRs,
        total_rs: resolved.totalRs,
        status: 'order_placed',
      })
      .select(ORDER_SELECT)
      .single();

    if (insertError || !order) {
      return NextResponse.json(
        { error: insertError?.message ?? 'failed to create order' },
        { status: 500 },
      );
    }

    // Mirror into the Sales Pipeline as a deal. Best-effort: a
    // mirror failure is logged, never blocks the order itself.
    try {
      await mirrorOrderToDeal(createSupabaseDealMirrorStore(supabase), {
        accountId,
        userId,
        order: order as Order,
      });
    } catch (err) {
      console.error('[orders] deal mirror failed (order kept):', err);
    }

    return NextResponse.json({ order }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
