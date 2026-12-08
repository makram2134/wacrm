import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  listFeedback,
  listPendingFeedbackOrders,
  saveFeedback,
  validateFeedbackInput,
} from '@/lib/experience/feedback';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/experience/feedback — list the account's feedback
 * rows, newest first.
 *   ?order_id=<uuid>  — the rating for one order (may be empty)
 *   ?pending=true     — delivered orders with no rating yet
 *     (returns { pending: [...] } instead of { feedback: [...] }).
 * A missing table reads as an empty list, never a 500.
 *
 * POST /api/experience/feedback — record (or update) a rating.
 * Body: { order_id, rating: 1..5, comment? }. The order must be
 * `delivered`; anything else is a 400. No rating request is
 * sent by this endpoint — the agent asks through the existing
 * template/broadcast flow.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const searchParams = new URL(request.url).searchParams;

    if (searchParams.get('pending') === 'true') {
      const pending = await listPendingFeedbackOrders(supabase, accountId);
      return NextResponse.json({ pending });
    }

    const orderId = searchParams.get('order_id') ?? undefined;
    const feedback = await listFeedback(supabase, accountId, orderId);
    return NextResponse.json({ feedback });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    const validated = validateFeedbackInput(body);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 }
      );
    }

    const feedback = await saveFeedback(
      supabase,
      accountId,
      validated.feedback
    );
    return NextResponse.json({ feedback }, { status: 201 });
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === 'order not found') {
        return NextResponse.json({ error: error.message }, { status: 404 });
      }
      if (
        error.message === 'feedback can only be recorded for delivered orders'
      ) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'order feedback is not available yet' },
          { status: 500 }
        );
      }
    }
    return toErrorResponse(error);
  }
}
