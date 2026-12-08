// GET /api/deals/[id] — deal detail + its distributions and
// their per-recipient relevance rows (for the review screen).

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;
    const { data: deal, error: dealError } = await supabase
      .from('marketing_deals')
      .select('*')
      .eq('account_id', accountId)
      .eq('id', id)
      .maybeSingle();
    if (dealError) {
      if (isMissingTableError(dealError)) {
        return NextResponse.json({ error: 'Deal not found.' }, { status: 404 });
      }
      return NextResponse.json({ error: dealError.message }, { status: 500 });
    }
    if (!deal) return NextResponse.json({ error: 'Deal not found.' }, { status: 404 });

    const { data: distributions } = await supabase
      .from('marketing_deal_distributions')
      .select('*')
      .eq('account_id', accountId)
      .eq('deal_id', id)
      .order('created_at', { ascending: false });
    const distIds = ((distributions ?? []) as { id: string }[]).map((d) => d.id);
    let recipients: unknown[] = [];
    if (distIds.length > 0) {
      const { data } = await supabase
        .from('marketing_deal_distribution_recipients')
        .select('*, contact:contacts(id, name, phone)')
        .in('distribution_id', distIds)
        .order('relevance_score', { ascending: false });
      recipients = data ?? [];
    }
    return NextResponse.json({ deal, distributions: distributions ?? [], recipients });
  } catch (error) {
    return toErrorResponse(error);
  }
}
