import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import {
  createLuckyDrawStore,
  LUCKY_DRAW_STRINGS,
  performDraw,
} from '@/lib/sales/lucky-draw';

type RouteParams = { params: Promise<{ id: string }> };

/**
 * POST /api/sales/lucky-draws/[id]/draw — perform the draw.
 *
 * Picks a winner from the broadcast responders (recipients whose
 * broadcast_recipients status is 'replied'), creates a single-use
 * 10% promo code (7 days) and marks the draw 'drawn'. Rejects a
 * draw that is already drawn/cancelled or has no responders.
 * The winner is NOT messaged here — the agent notifies them.
 */
export async function POST(_request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const store = createLuckyDrawStore(supabase);
    try {
      const result = await performDraw(store, {
        drawId: id,
        accountId,
      });
      if (!result.ok) {
        const status = result.reason === 'not_found' ? 404 : 409;
        const message =
          result.reason === 'not_found'
            ? LUCKY_DRAW_STRINGS['sales.luckyDraws.notFound']
            : result.reason === 'already_drawn'
              ? LUCKY_DRAW_STRINGS['sales.luckyDraws.alreadyDrawn']
              : result.reason === 'cancelled'
                ? LUCKY_DRAW_STRINGS['sales.luckyDraws.cancelled']
                : LUCKY_DRAW_STRINGS['sales.luckyDraws.noResponders'];
        return NextResponse.json({ error: message }, { status });
      }
      return NextResponse.json({
        lucky_draw: result.draw,
        winner_contact_id: result.winnerContactId,
        promo_code: result.promoCode,
      });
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
