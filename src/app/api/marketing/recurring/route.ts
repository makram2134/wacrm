import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  computeNextRun,
  validateRecurringBroadcast,
} from '@/lib/marketing/recurring';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/marketing/recurring — list the account's recurring
 * broadcasts, newest first. A missing table (migration 076 not
 * applied) reads as an empty list, never a 500.
 *
 * POST /api/marketing/recurring — create a recurring broadcast
 * (admin only). Body: { name, template_name, template_language?,
 * weekday (0=Sunday..6=Saturday), time_of_day "HH:MM",
 * timezone? (default Asia/Karachi), segment_id?, audience_filter?,
 * template_variables?, is_active? }. `next_run_at` is computed
 * server-side from the weekday + time + timezone.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const { data, error } = await supabase
      .from('recurring_broadcasts')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false });

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ recurring: [] });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ recurring: data ?? [] });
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
        { error: 'recurring broadcast must be a JSON object' },
        { status: 400 }
      );
    }

    const validated = validateRecurringBroadcast(body);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 }
      );
    }

    const nextRun = computeNextRun(
      validated.value.weekday,
      validated.value.time_of_day,
      validated.value.timezone
    );

    const { data, error } = await supabase
      .from('recurring_broadcasts')
      .insert({
        account_id: accountId,
        ...validated.value,
        next_run_at: nextRun.toISOString(),
      })
      .select()
      .single();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'recurring broadcasts are not available yet' },
          { status: 500 }
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ recurring: data }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
