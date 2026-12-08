// ============================================================
// Bulk-message opt-outs (Feature 7 policy guard).
//
//   POST   /api/bulk-messages/opt-outs { contact_id } — record an
//          opt-out; the contact is skipped by every future bulk
//          campaign and deal distribution.
//   DELETE /api/bulk-messages/opt-outs { contact_id } — remove it
//          (customer asked to receive offers again).
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const contactId = typeof body?.contact_id === 'string' ? body.contact_id : '';
    if (!contactId) {
      return NextResponse.json({ error: 'contact_id is required' }, { status: 400 });
    }
    const { error } = await supabase
      .from('bulk_message_opt_outs')
      .upsert({ account_id: accountId, contact_id: contactId }, { onConflict: 'account_id,contact_id' });
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ opted_out: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const contactId = typeof body?.contact_id === 'string' ? body.contact_id : '';
    if (!contactId) {
      return NextResponse.json({ error: 'contact_id is required' }, { status: 400 });
    }
    const { error } = await supabase
      .from('bulk_message_opt_outs')
      .delete()
      .eq('account_id', accountId)
      .eq('contact_id', contactId);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ opted_out: false });
  } catch (error) {
    return toErrorResponse(error);
  }
}
