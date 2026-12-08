import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  computeNextRun,
  validateRecurringBroadcast,
} from '@/lib/marketing/recurring';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/marketing/recurring/[id] — one recurring broadcast.
 * PUT — update it (admin only; partial body, merged over the
 * current row). Changing weekday / time_of_day / timezone
 * recomputes `next_run_at` from now.
 * DELETE — delete it (admin only).
 * A missing table reads as "not found", never a 500.
 */

async function loadRecurring(
  supabase: Awaited<ReturnType<typeof requireRole>>['supabase'],
  accountId: string,
  id: string
) {
  const { data, error } = await supabase
    .from('recurring_broadcasts')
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

    const row = await loadRecurring(supabase, accountId, id);
    if (!row) {
      return NextResponse.json(
        { error: 'recurring broadcast not found' },
        { status: 404 }
      );
    }

    return NextResponse.json({ recurring: row });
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
        { error: 'recurring broadcast must be a JSON object' },
        { status: 400 }
      );
    }

    const current = await loadRecurring(supabase, accountId, id);
    if (!current) {
      return NextResponse.json(
        { error: 'recurring broadcast not found' },
        { status: 404 }
      );
    }

    const validated = validateRecurringBroadcast(body, current);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 }
      );
    }

    const scheduleChanged =
      validated.value.weekday !== current.weekday ||
      validated.value.time_of_day !== current.time_of_day ||
      validated.value.timezone !== (current.timezone || 'Asia/Karachi');

    const patch: Record<string, unknown> = {
      ...validated.value,
      updated_at: new Date().toISOString(),
    };
    if (scheduleChanged) {
      patch.next_run_at = computeNextRun(
        validated.value.weekday,
        validated.value.time_of_day,
        validated.value.timezone
      ).toISOString();
    }

    const { data, error } = await supabase
      .from('recurring_broadcasts')
      .update(patch)
      .eq('account_id', accountId)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ recurring: data });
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

    const current = await loadRecurring(supabase, accountId, id);
    if (!current) {
      return NextResponse.json(
        { error: 'recurring broadcast not found' },
        { status: 404 }
      );
    }

    const { error } = await supabase
      .from('recurring_broadcasts')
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
