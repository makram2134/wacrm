import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { mergeContacts } from '@/lib/experience/merge';
import { isMissingColumnError, isMissingTableError } from '@/lib/sales/db';

/**
 * POST /api/experience/contacts/[id]/merge — fold a duplicate
 * contact into this one (admin only). Body: { duplicate_id }.
 * Re-points conversations, orders, follow_ups, appointments,
 * order_drafts, support_tickets, order_feedback and custom-field
 * values to the survivor, fills blank survivor fields, inherits
 * VIP, then deletes the duplicate. Tables that do not exist yet
 * (migration 077 not applied) are skipped and reported in
 * `skippedTables` — the merge still completes.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const { id } = await params;

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'body must be a JSON object' }, { status: 400 });
    }
    const duplicateId = typeof body.duplicate_id === 'string' ? body.duplicate_id.trim() : '';
    if (!duplicateId) {
      return NextResponse.json({ error: 'duplicate_id is required' }, { status: 400 });
    }
    if (duplicateId === id) {
      return NextResponse.json(
        { error: 'a contact cannot be merged into itself' },
        { status: 400 }
      );
    }

    const summary = await mergeContacts(supabase, accountId, id, duplicateId);
    return NextResponse.json({ merged: summary });
  } catch (error) {
    if (error instanceof Error) {
      if (
        error.message.includes('not found') ||
        error.message.includes('cannot be merged into itself') ||
        error.message.includes('are required')
      ) {
        const status = error.message.includes('not found') ? 404 : 400;
        return NextResponse.json({ error: error.message }, { status });
      }
      if (isMissingTableError(error) || isMissingColumnError(error)) {
        return NextResponse.json(
          { error: 'contact history is not available yet' },
          { status: 503 }
        );
      }
    }
    return toErrorResponse(error);
  }
}
