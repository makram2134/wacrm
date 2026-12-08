import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  fetchCustomFieldValues,
  saveCustomFieldValues,
  validateCustomFieldEntries,
} from '@/lib/experience/custom-fields';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/experience/contacts/[id]/custom-fields — the contact's
 * free-form custom fields as { key: value }. A missing table
 * (migration 077 not applied) reads as no fields, never a 500.
 *
 * POST — save a batch: { fields: { key: value } }. Keys are
 * normalised to lowercase snake_case; a blank value clears that
 * field. Returns the full field map afterwards.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const fields = await fetchCustomFieldValues(supabase, accountId, id);
    return NextResponse.json({ fields });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const body = await request.json().catch(() => null);
    const validated = validateCustomFieldEntries(body);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 }
      );
    }

    const fields = await saveCustomFieldValues(
      supabase,
      accountId,
      id,
      validated.entries
    );
    return NextResponse.json({ fields });
  } catch (error) {
    if (error instanceof Error && isMissingTableError(error)) {
      return NextResponse.json(
        { error: 'custom fields are not available yet' },
        { status: 503 }
      );
    }
    if (
      error instanceof Error &&
      error.message.includes('not available yet')
    ) {
      return NextResponse.json({ error: error.message }, { status: 503 });
    }
    return toErrorResponse(error);
  }
}
