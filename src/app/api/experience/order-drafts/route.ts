import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/experience/order-drafts — list the account's voice
 * (and other-source) order drafts, newest first. Query:
 * ?status=draft|confirmed|cancelled ?contact_id=<uuid>
 * ?limit=<n>. A missing table (migration not applied) reads as
 * an empty list, never a 500.
 *
 * Drafts are NEVER real orders: they exist only for the agent to
 * confirm (POST .../[id]/confirm) or cancel (POST
 * .../[id]/cancel). A voice note can only ever create a draft.
 */
const DRAFT_SELECT = '*, contact:contacts(id, name, phone)';

export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const url = new URL(request.url);
    const status = url.searchParams.get('status');
    const contactId = url.searchParams.get('contact_id');
    const limit = Math.min(
      Math.max(Number.parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 1),
      200,
    );

    if (
      status !== null &&
      !['draft', 'confirmed', 'cancelled'].includes(status)
    ) {
      return NextResponse.json(
        { error: 'invalid status filter' },
        { status: 400 },
      );
    }

    let query = supabase
      .from('order_drafts')
      .select(DRAFT_SELECT)
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (status) query = query.eq('status', status);
    if (contactId) query = query.eq('contact_id', contactId);

    const { data, error } = await query;
    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ order_drafts: [] });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ order_drafts: data ?? [] });
  } catch (error) {
    return toErrorResponse(error);
  }
}
