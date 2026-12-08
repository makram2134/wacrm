import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { createSupabaseInstallmentsStore } from '@/lib/payments/installments';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * PATCH /api/installments/[id] — mark an installment paid.
 * Body: { status: 'paid' }
 * Only pending -> paid is allowed; an already-paid (or missing)
 * installment is a 400/404, never a silent no-op.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id: installmentId } = await params;

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'body must be a JSON object' },
        { status: 400 }
      );
    }
    const { status } = body as { status?: unknown };
    if (status !== 'paid') {
      return NextResponse.json(
        { error: "status must be 'paid'" },
        { status: 400 }
      );
    }

    const { data: current, error: readError } = await supabase
      .from('installments')
      .select('id, status')
      .eq('id', installmentId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (readError) throw readError;
    if (!current) {
      return NextResponse.json(
        { error: 'installment not found' },
        { status: 404 }
      );
    }
    if ((current as { status: string }).status !== 'pending') {
      return NextResponse.json(
        { error: 'installment is already paid' },
        { status: 400 }
      );
    }

    const store = createSupabaseInstallmentsStore(supabase);
    const installment = await store.markPaid(accountId, installmentId);
    if (!installment) {
      return NextResponse.json(
        { error: 'installment is already paid' },
        { status: 400 }
      );
    }
    return NextResponse.json({ installment });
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
