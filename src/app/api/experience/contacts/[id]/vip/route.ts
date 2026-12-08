import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingColumnError } from '@/lib/sales/db';

/**
 * POST /api/experience/contacts/[id]/vip — toggle the VIP flag
 * (agent+). Body: { is_vip: boolean }. The column lands with
 * migration 077; until then the toggle reports unavailable (503)
 * instead of a 500.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || typeof body.is_vip !== 'boolean') {
      return NextResponse.json({ error: 'is_vip (boolean) is required' }, { status: 400 });
    }

    const { data, error } = await supabase
      .from('contacts')
      .update({ is_vip: body.is_vip })
      .eq('account_id', accountId)
      .eq('id', id)
      .select('id, is_vip')
      .single();

    if (error) {
      if (isMissingColumnError(error)) {
        return NextResponse.json(
          { error: 'VIP flag is not available yet (migration 077 has not been applied)' },
          { status: 503 }
        );
      }
      if (error.code === 'PGRST116') {
        return NextResponse.json({ error: 'contact not found' }, { status: 404 });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ contactId: id, is_vip: (data as { is_vip?: boolean }).is_vip ?? body.is_vip });
  } catch (error) {
    return toErrorResponse(error);
  }
}
