import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/marketing/scheduled — broadcasts queued to go out
 * (status `scheduled` or `sending`), newest first. This is what the
 * Scheduled campaigns page lists; the existing run-due cron sends
 * them. A missing table reads as an empty list, never a 500.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const { data, error } = await supabase
      .from('broadcasts')
      .select('*')
      .eq('account_id', accountId)
      .in('status', ['scheduled', 'sending'])
      .order('created_at', { ascending: false });

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ broadcasts: [] });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ broadcasts: data ?? [] });
  } catch (error) {
    return toErrorResponse(error);
  }
}
