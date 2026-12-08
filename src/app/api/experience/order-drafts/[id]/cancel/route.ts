import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * POST /api/experience/order-drafts/[id]/cancel — the agent
 * discards a voice-order draft. Only a `draft` can be cancelled;
 * confirmed drafts already became real orders (cancel those in
 * Orders instead).
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const { data: draft, error: readError } = await supabase
      .from('order_drafts')
      .select('id, status')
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

    const { data, error } = await supabase
      .from('order_drafts')
      .update({ status: 'cancelled' })
      .eq('id', id)
      .eq('account_id', accountId)
      .select('*')
      .single();
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    return NextResponse.json({ draft: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}
