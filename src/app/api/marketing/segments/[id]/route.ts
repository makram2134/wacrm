import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  resolveSegmentContacts,
  validateSegmentRules,
} from '@/lib/marketing/segments';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/marketing/segments/[id] — one segment with a live member
 * preview count (resolves the rules to contacts right now).
 * A missing table reads as "not found", never a 500.
 *
 * PUT /api/marketing/segments/[id] — rename / replace rules
 * (admin only). Body may be partial.
 *
 * DELETE /api/marketing/segments/[id] — delete the segment
 * (admin only). Recurring broadcasts pointing at it keep their
 * `segment_id` as NULL via the migration's ON DELETE SET NULL.
 */

async function loadSegment(
  supabase: Awaited<ReturnType<typeof requireRole>>['supabase'],
  accountId: string,
  id: string
) {
  const { data, error } = await supabase
    .from('broadcast_segments')
    .select('*')
    .eq('account_id', accountId)
    .eq('id', id)
    .single();
  if (error) {
    if (error.code === 'PGRST116' || isMissingTableError(error)) return null;
    throw new Error(error.message);
  }
  return data;
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const segment = await loadSegment(supabase, accountId, id);
    if (!segment) {
      return NextResponse.json({ error: 'segment not found' }, { status: 404 });
    }

    const validated = validateSegmentRules(segment.rules);
    const rules = validated.ok ? validated.rules : [];
    let memberCount: number | null = null;
    try {
      const contacts = await resolveSegmentContacts(supabase, accountId, rules);
      memberCount = contacts.length;
    } catch (err) {
      // A broken rule set must not turn the read into a 500 — the
      // segment is still listable; the count is just unknown.
      console.error('[segments] preview count failed:', err);
    }

    return NextResponse.json({ segment, memberCount });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const { id } = await params;

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'segment must be a JSON object' },
        { status: 400 }
      );
    }

    const current = await loadSegment(supabase, accountId, id);
    if (!current) {
      return NextResponse.json({ error: 'segment not found' }, { status: 404 });
    }

    const name =
      body.name === undefined
        ? current.name
        : typeof body.name === 'string'
          ? body.name.trim()
          : '';
    if (!name) {
      return NextResponse.json({ error: 'name is required' }, { status: 400 });
    }

    let rules = current.rules;
    if (body.rules !== undefined) {
      const validated = validateSegmentRules(body.rules);
      if (!validated.ok) {
        return NextResponse.json(
          { error: validated.errors.join('; ') },
          { status: 400 }
        );
      }
      rules = validated.rules;
    }

    const { data, error } = await supabase
      .from('broadcast_segments')
      .update({ name, rules, updated_at: new Date().toISOString() })
      .eq('account_id', accountId)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ segment: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const { id } = await params;

    const current = await loadSegment(supabase, accountId, id);
    if (!current) {
      return NextResponse.json({ error: 'segment not found' }, { status: 404 });
    }

    const { error } = await supabase
      .from('broadcast_segments')
      .delete()
      .eq('account_id', accountId)
      .eq('id', id);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ deleted: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
