import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  buildInstallmentPlan,
  createSupabaseInstallmentsStore,
} from '@/lib/payments/installments';
import { isMissingTableError } from '@/lib/sales/db';

interface OrderRow {
  id: string;
  total_rs: number;
  discount_rs: number | null;
  wallet_deducted_rs: number | null;
  status: string;
}

async function findOrder(
  supabase: SupabaseClient,
  accountId: string,
  orderId: string
): Promise<OrderRow | null> {
  const { data, error } = await supabase
    .from('orders')
    .select('id, total_rs, discount_rs, wallet_deducted_rs, status')
    .eq('id', orderId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) {
    // Pre-075 database: wallet_deducted_rs does not exist yet.
    // Retry without it — a plan can still be built from
    // total - discount.
    if (
      typeof (error as { code?: unknown }).code === 'string' &&
      (error as { code: string }).code === '42703'
    ) {
      const retry = await supabase
        .from('orders')
        .select('id, total_rs, discount_rs, status')
        .eq('id', orderId)
        .eq('account_id', accountId)
        .maybeSingle();
      if (retry.error) throw retry.error;
      const row = retry.data as Omit<OrderRow, 'wallet_deducted_rs'> | null;
      return row ? { ...row, wallet_deducted_rs: 0 } : null;
    }
    throw error;
  }
  return data as OrderRow | null;
}

/**
 * GET /api/orders/[id]/installments — the order's installment
 * plan, in installment order (empty when none exists).
 *
 * POST /api/orders/[id]/installments — create the plan.
 * Body: { count, first_due_date? }
 * The plan splits the amount due (total - discount - wallet)
 * into `count` installments (2–12). Rejected when a plan
 * already exists, the order is cancelled, or nothing is due.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id: orderId } = await params;

    const order = await findOrder(supabase, accountId, orderId);
    if (!order) {
      return NextResponse.json({ error: 'order not found' }, { status: 404 });
    }

    const store = createSupabaseInstallmentsStore(supabase);
    const installments = await store.listForOrder(accountId, orderId);
    return NextResponse.json({ installments });
  } catch (error) {
    if (isMissingTableError(error)) {
      return NextResponse.json({ installments: [] });
    }
    return toErrorResponse(error);
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id: orderId } = await params;

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'body must be a JSON object' },
        { status: 400 }
      );
    }
    const { count, first_due_date } = body as {
      count?: unknown;
      first_due_date?: unknown;
    };
    if (
      first_due_date !== undefined &&
      first_due_date !== null &&
      typeof first_due_date !== 'string'
    ) {
      return NextResponse.json(
        { error: 'first_due_date must be a YYYY-MM-DD date' },
        { status: 400 }
      );
    }

    const order = await findOrder(supabase, accountId, orderId);
    if (!order) {
      return NextResponse.json({ error: 'order not found' }, { status: 404 });
    }
    if (order.status === 'cancelled') {
      return NextResponse.json(
        { error: 'order is cancelled' },
        { status: 400 }
      );
    }

    const store = createSupabaseInstallmentsStore(supabase);
    const existing = await store.listForOrder(accountId, orderId);
    if (existing.length > 0) {
      return NextResponse.json(
        { error: 'installment plan already exists' },
        { status: 409 }
      );
    }

    const amountDue =
      Number(order.total_rs) -
      Number(order.discount_rs ?? 0) -
      Number(order.wallet_deducted_rs ?? 0);
    if (amountDue <= 0) {
      return NextResponse.json(
        { error: 'order has no amount due' },
        { status: 400 }
      );
    }

    let items;
    try {
      items = buildInstallmentPlan({
        amountDueRs: amountDue,
        count: count as number,
        firstDueDate: (first_due_date as string | null) ?? null,
      });
    } catch (error) {
      if (error instanceof Error) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
      throw error;
    }

    const installments = await store.createPlan(accountId, orderId, items);
    return NextResponse.json({ installments }, { status: 201 });
  } catch (error) {
    if (isMissingTableError(error)) {
      return NextResponse.json(
        { error: 'installments are not available yet' },
        { status: 500 }
      );
    }
    return toErrorResponse(error);
  }
}
