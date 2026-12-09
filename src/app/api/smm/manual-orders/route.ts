import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isManualOrderStatus, type ManualOrder } from '@/lib/smm/types';
import { classifyServiceLink } from '@/lib/smm/link-detection';
import { isMissingTableError } from '@/lib/sales/db';

const MANUAL_ORDER_SELECT =
  '*, contact:contacts(id, name, phone)';

/** Non-terminal queue statuses — an entry in one of these is "active". */
const ACTIVE_MANUAL_ORDER_STATUSES = [
  'awaiting_order_id',
  'placed',
  'pending',
  'in_progress',
  'processing',
] as const;

function missingTableResponse() {
  return NextResponse.json(
    {
      error:
        'manual_orders table is not available yet — apply migration 081 before adding manual orders',
    },
    { status: 503 },
  );
}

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

/**
 * POST /api/smm/manual-orders — manually add a queue entry for a
 * link the customer already sent (the case the webhook auto-queue
 * misses: the link arrived BEFORE any payment_done order existed,
 * so the webhook created nothing).
 *
 * Body:
 *   {
 *     conversation_id: string (required),
 *     service_link: string (required, http(s) service URL),
 *     panel_order_id?: string (optional, max 64 chars)
 *   }
 * Unknown fields are rejected with 400.
 *
 * order_id derivation (no migration needed — `manual_orders`
 * already has order_id NOT NULL + UNIQUE(order_id), so the row
 * must point at a real order; the POST derives it instead of
 * asking the caller for it):
 *   1. latest `payment_done` order in the conversation
 *      (same query shape as SmmWebhookStore.findLatestPaidOrder);
 *   2. else the latest order of any status in the conversation;
 *   3. else 400 'no order for this conversation'.
 * service_name comes from that derived order (null if none).
 *
 * Dedupe (both checked before insert, existing row's id returned):
 *   1. an entry already exists for the derived order_id, any
 *      status → 409. The UNIQUE(order_id) constraint forbids a
 *      second row, and a terminal entry (completed / partial /
 *      canceled) is never resurrected.
 *   2. an ACTIVE entry (awaiting_order_id, placed, pending,
 *      in_progress, processing) already exists for the same
 *      conversation + same service_link → 409.
 *
 * Status is 'placed' when a panel Order ID is given, otherwise
 * 'awaiting_order_id'. A missing `manual_orders` table returns
 * 503, never fake success and never a 500-with-stack.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'body must be a JSON object' }, { status: 400 });
    }
    const allowedKeys = ['conversation_id', 'service_link', 'panel_order_id'];
    const unknownKeys = Object.keys(body).filter((k) => !allowedKeys.includes(k));
    if (unknownKeys.length > 0) {
      return NextResponse.json(
        { error: `unknown field(s): ${unknownKeys.join(', ')}` },
        { status: 400 },
      );
    }
    const {
      conversation_id: conversationId,
      service_link: serviceLink,
      panel_order_id: panelOrderId,
    } = body as {
      conversation_id?: unknown
      service_link?: unknown
      panel_order_id?: unknown
    };

    if (typeof conversationId !== 'string' || conversationId.trim() === '') {
      return NextResponse.json(
        { error: 'conversation_id is required' },
        { status: 400 },
      );
    }
    if (typeof serviceLink !== 'string' || serviceLink.trim() === '') {
      return NextResponse.json(
        { error: 'service_link is required' },
        { status: 400 },
      );
    }
    let panelOrderIdValue: string | null = null;
    if (panelOrderId !== undefined && panelOrderId !== null) {
      if (typeof panelOrderId !== 'string') {
        return NextResponse.json(
          { error: 'panel_order_id must be a string' },
          { status: 400 },
        );
      }
      panelOrderIdValue = panelOrderId.trim();
      if (panelOrderIdValue === '' || panelOrderIdValue.length > 64) {
        return NextResponse.json(
          { error: 'panel_order_id must be 1–64 characters' },
          { status: 400 },
        );
      }
    }

    // service_link: must be an http(s) URL and classify as a
    // service link. Payment links (JazzCash / Easypaisa) and
    // unparseable URLs classify to null and are rejected.
    const link = serviceLink.trim();
    let parsed: URL;
    try {
      parsed = new URL(link);
    } catch {
      return NextResponse.json(
        { error: 'service_link must be a valid http(s) URL' },
        { status: 400 },
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return NextResponse.json(
        { error: 'service_link must be a valid http(s) URL' },
        { status: 400 },
      );
    }
    const serviceType = classifyServiceLink(link);
    if (!serviceType) {
      return NextResponse.json(
        { error: 'not a service link' },
        { status: 400 },
      );
    }

    // Conversation must exist AND belong to the caller's account
    // (404 either way — never leak another account's conversations).
    const { data: conversation, error: convError } = await supabase
      .from('conversations')
      .select('id, contact_id, account_id')
      .eq('id', conversationId.trim())
      .eq('account_id', accountId)
      .maybeSingle();
    if (convError) {
      return NextResponse.json({ error: convError.message }, { status: 500 });
    }
    if (!conversation) {
      return NextResponse.json(
        { error: 'conversation not found' },
        { status: 404 },
      );
    }
    const conv = conversation as {
      id: string
      contact_id: string | null
      account_id: string
    };
    if (!conv.contact_id) {
      return NextResponse.json(
        { error: 'conversation has no contact' },
        { status: 400 },
      );
    }

    // order_id derivation: latest payment_done order first, else
    // latest order of any status, else 400.
    const findLatestOrder = async (onlyPaid: boolean) => {
      let query = supabase
        .from('orders')
        .select('id, service_name')
        .eq('conversation_id', conv.id)
        .order('updated_at', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(1);
      if (onlyPaid) query = query.eq('status', 'payment_done');
      return query.maybeSingle();
    };
    const { data: paidOrder, error: paidError } =
      await findLatestOrder(true);
    if (paidError) {
      return NextResponse.json({ error: paidError.message }, { status: 500 });
    }
    let derivedOrder = paidOrder as {
      id: string
      service_name: string | null
    } | null;
    if (!derivedOrder) {
      const { data: anyOrder, error: anyError } =
        await findLatestOrder(false);
      if (anyError) {
        return NextResponse.json({ error: anyError.message }, { status: 500 });
      }
      derivedOrder = anyOrder as {
        id: string
        service_name: string | null
      } | null;
    }
    if (!derivedOrder) {
      return NextResponse.json(
        { error: 'no order for this conversation' },
        { status: 400 },
      );
    }

    // Dedupe 1: one entry per order (UNIQUE(order_id)) — any
    // status, including terminal (never resurrected).
    const { data: byOrder, error: byOrderError } = await supabase
      .from('manual_orders')
      .select('id, status')
      .eq('order_id', derivedOrder.id)
      .maybeSingle();
    if (byOrderError) {
      if (isMissingTableError(byOrderError)) return missingTableResponse();
      return NextResponse.json({ error: byOrderError.message }, { status: 500 });
    }
    if (byOrder) {
      const existing = byOrder as { id: string; status: string };
      return NextResponse.json(
        {
          error:
            `a manual order already exists for this order (status: ${existing.status}); ` +
            'a terminal entry is never resurrected',
          existing_id: existing.id,
        },
        { status: 409 },
      );
    }

    // Dedupe 2: an ACTIVE entry for the same conversation + link.
    const { data: byLink, error: byLinkError } = await supabase
      .from('manual_orders')
      .select('id')
      .eq('conversation_id', conv.id)
      .eq('service_link', link)
      .in('status', [...ACTIVE_MANUAL_ORDER_STATUSES])
      .maybeSingle();
    if (byLinkError) {
      if (isMissingTableError(byLinkError)) return missingTableResponse();
      return NextResponse.json({ error: byLinkError.message }, { status: 500 });
    }
    if (byLink) {
      const existing = byLink as { id: string };
      return NextResponse.json(
        {
          error:
            'an active manual order already exists for this conversation and link',
          existing_id: existing.id,
        },
        { status: 409 },
      );
    }

    const status = panelOrderIdValue ? 'placed' : 'awaiting_order_id';
    const { data, error } = await supabase
      .from('manual_orders')
      .insert({
        account_id: accountId,
        order_id: derivedOrder.id,
        contact_id: conv.contact_id,
        conversation_id: conv.id,
        service_name: derivedOrder.service_name ?? null,
        service_link: link,
        service_type: serviceType,
        status,
        panel_order_id: panelOrderIdValue,
      })
      .select(MANUAL_ORDER_SELECT)
      .single();
    if (error) {
      if (isMissingTableError(error)) return missingTableResponse();
      // Race guard: a concurrent insert hit UNIQUE(order_id).
      if ((error as { code?: string }).code === '23505') {
        return NextResponse.json(
          {
            error:
              'a manual order already exists for this order; a terminal entry is never resurrected',
          },
          { status: 409 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json(
      { order: data as ManualOrder },
      { status: 201 },
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}
