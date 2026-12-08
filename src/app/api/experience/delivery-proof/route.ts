import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  addDeliveryProof,
  listDeliveryProofs,
  validateDeliveryProofInput,
} from '@/lib/experience/delivery-proof';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/experience/delivery-proof — list the account's
 * delivery proofs, newest first. Optional ?order_id=<uuid>.
 * A missing table reads as an empty list, never a 500.
 *
 * POST /api/experience/delivery-proof — attach proof to a
 * delivered order.
 * Body: { order_id, kind: 'screenshot' | 'note',
 *         media_url? (screenshot), note? (note) }.
 * The order must be `delivered`; anything else is a 400.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const orderId =
      new URL(request.url).searchParams.get('order_id') ?? undefined;

    const proofs = await listDeliveryProofs(supabase, accountId, orderId);
    return NextResponse.json({ proofs });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    const validated = validateDeliveryProofInput(body);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 }
      );
    }

    const proof = await addDeliveryProof(supabase, accountId, validated.proof);
    return NextResponse.json({ proof }, { status: 201 });
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === 'order not found') {
        return NextResponse.json({ error: error.message }, { status: 404 });
      }
      if (
        error.message ===
        'delivery proof can only be attached to delivered orders'
      ) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'delivery proof is not available yet' },
          { status: 500 }
        );
      }
    }
    return toErrorResponse(error);
  }
}
