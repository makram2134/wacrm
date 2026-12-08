// ============================================================
// GET /api/push/status — does this account have any FCM device
// registered for push notifications?
//
// Lets the account owner (and support) check from the browser
// whether the WA CRM Inbox Android app ever registered its token,
// without touching the database: { registered, count, updatedAt }.
// `updatedAt` is the newest token row, so a stale registration is
// visible too. Read-only, same auth as /api/push/register.
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';

// Never serve a cached answer — the point is the live table state.
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const { supabase, accountId } = await getCurrentAccount();

    const { data, error } = await supabase
      .from('device_tokens')
      .select('token, updated_at')
      .eq('account_id', accountId);

    if (error) {
      console.error('[push/status] lookup failed:', error.message);
      return NextResponse.json(
        { error: 'Could not check push status' },
        { status: 500 }
      );
    }

    const rows = (data ?? []) as { token: string; updated_at: string | null }[];
    const updatedAt = rows.reduce<string | null>((latest, row) => {
      const at = row.updated_at ?? null;
      return !latest || (at && at > latest) ? at : latest;
    }, null);

    return NextResponse.json({
      registered: rows.length > 0,
      count: rows.length,
      updatedAt,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
