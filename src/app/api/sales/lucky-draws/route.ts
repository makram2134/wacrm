import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import {
  createLuckyDrawStore,
  LUCKY_DRAW_STRINGS,
} from '@/lib/sales/lucky-draw';

/**
 * GET /api/sales/lucky-draws — list the account's lucky draws,
 * newest first. A missing table reads as an empty list.
 *
 * POST /api/sales/lucky-draws — create a draw. Body:
 *   { broadcast_id? }
 * A broadcast_id pins the draw to that broadcast's responders;
 * without one the draw has no responder pool and cannot be
 * drawn. The broadcast must exist when given.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const store = createLuckyDrawStore(supabase);
    const lucky_draws = await store.list(accountId);
    return NextResponse.json({ lucky_draws });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'lucky draw must be a JSON object' },
        { status: 400 }
      );
    }
    const broadcastId =
      typeof body.broadcast_id === 'string' && body.broadcast_id.trim()
        ? body.broadcast_id.trim()
        : null;

    if (broadcastId) {
      const { data, error } = await supabase
        .from('broadcasts')
        .select('id')
        .eq('id', broadcastId)
        .maybeSingle();
      if (error) {
        if (!isMissingTableError(error)) {
          return NextResponse.json({ error: error.message }, { status: 500 });
        }
      } else if (!data) {
        return NextResponse.json(
          { error: LUCKY_DRAW_STRINGS['sales.luckyDraws.broadcastNotFound'] },
          { status: 400 }
        );
      }
    }

    const store = createLuckyDrawStore(supabase);
    try {
      const lucky_draw = await store.create({
        account_id: accountId,
        broadcast_id: broadcastId,
      });
      return NextResponse.json({ lucky_draw }, { status: 201 });
    } catch (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: LUCKY_DRAW_STRINGS['sales.luckyDraws.unavailable'] },
          { status: 500 }
        );
      }
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Unknown error' },
        { status: 500 }
      );
    }
  } catch (error) {
    return toErrorResponse(error);
  }
}
