import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { validateSegmentRules } from '@/lib/marketing/segments';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/marketing/segments — list the account's broadcast
 * segments, newest first. A missing table (migration 076 not
 * applied) reads as an empty list, never a 500.
 *
 * POST /api/marketing/segments — create a segment (admin only).
 * Body: { name, rules: [{ kind, ...params }] } — rules are validated
 * by validateSegmentRules (AND-combined; empty means all contacts).
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const { data, error } = await supabase
      .from('broadcast_segments')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false });

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ segments: [] });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ segments: data ?? [] });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'segment must be a JSON object' },
        { status: 400 }
      );
    }

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) {
      return NextResponse.json({ error: 'name is required' }, { status: 400 });
    }

    const validated = validateSegmentRules(body.rules);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 }
      );
    }

    const { data, error } = await supabase
      .from('broadcast_segments')
      .insert({
        account_id: accountId,
        name,
        rules: validated.rules,
      })
      .select()
      .single();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'broadcast segments are not available yet' },
          { status: 500 }
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ segment: data }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
