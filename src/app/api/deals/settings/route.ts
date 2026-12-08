// ============================================================
// Deal auto-send setting (Feature 8).
//
// GET  /api/deals/settings — { auto_send_enabled }
// POST /api/deals/settings { auto_send_enabled: boolean }
//
// Default is FALSE (review required). Auto-send only fires when
// this setting AND the individual deal's auto_send are both on —
// a deal is never sent silently on first use.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getDealAutoSend, setDealAutoSend, DealError } from '@/lib/deals/service';

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    return NextResponse.json({ auto_send_enabled: await getDealAutoSend(supabase, accountId) });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body.auto_send_enabled !== 'boolean') {
      return NextResponse.json({ error: 'auto_send_enabled (boolean) is required' }, { status: 400 });
    }
    await setDealAutoSend(supabase, accountId, body.auto_send_enabled);
    return NextResponse.json({ auto_send_enabled: body.auto_send_enabled });
  } catch (error) {
    if (error instanceof DealError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    return toErrorResponse(error);
  }
}
