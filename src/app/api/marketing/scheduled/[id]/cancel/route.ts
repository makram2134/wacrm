import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';

/**
 * POST /api/marketing/scheduled/[id]/cancel — un-queue a scheduled
 * broadcast (admin only): status `scheduled` -> `draft` and the
 * `scheduled_at` is cleared, so the run-due cron will never pick it
 * up. A broadcast already `sending` cannot be cancelled (409) — its
 * sends are already fanning out. Any other status is a 409 too.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const { id } = await params;

    const { data: current, error: loadError } = await supabase
      .from('broadcasts')
      .select('*')
      .eq('account_id', accountId)
      .eq('id', id)
      .single();

    if (loadError || !current) {
      return NextResponse.json(
        { error: 'broadcast not found' },
        { status: 404 }
      );
    }

    if (current.status === 'sending') {
      return NextResponse.json(
        { error: 'broadcast is already sending and cannot be cancelled' },
        { status: 409 }
      );
    }
    if (current.status !== 'scheduled') {
      return NextResponse.json(
        {
          error: `only scheduled broadcasts can be cancelled (status is ${current.status})`,
        },
        { status: 409 }
      );
    }

    const { data, error } = await supabase
      .from('broadcasts')
      .update({ status: 'draft', scheduled_at: null })
      .eq('account_id', accountId)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ broadcast: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}
