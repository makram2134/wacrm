import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isUnclaimedPaymentProof } from '@/lib/orders/create-from-payment';
import { isMissingTableError } from '@/lib/sales/db';
import type { PaymentProof } from '@/lib/payments/proofs-store';

/**
 * GET /api/payments/unclaimed-proofs?conversation_id=<uuid> (agent+)
 *
 * The "Payment Received" candidates for one conversation: payment
 * screenshots Gemini vision already read as payments, with no
 * order linked yet. The inbox polls this alongside the open
 * proof orders so a payment message shows its label + the
 * "Send to AI to confirm this order" action.
 *
 * A row is claimable exactly when `isUnclaimedPaymentProof` says
 * so (vision done + vision said payment + no order linked). The
 * SQL filters do the same check; the helper re-checks each row
 * so a future filter change cannot leak a claimed or non-payment
 * row to the label. Fail-open on a missing table (pre-migration
 * database): no label, never a broken thread.
 *
 * Returns: { proofs: [{ message_id, amount_rs, sender_number,
 * sender_name, created_at }] } — newest first, max 50.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const conversationId = new URL(request.url).searchParams.get(
      'conversation_id',
    );
    if (!conversationId) {
      return NextResponse.json(
        { error: 'conversation_id is required' },
        { status: 400 },
      );
    }

    // Conversation must belong to this account — a missing row
    // means "not yours / not found" either way.
    const { data: conversation, error: convError } = await supabase
      .from('conversations')
      .select('id')
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (convError) {
      return NextResponse.json(
        { error: convError.message },
        { status: 500 },
      );
    }
    if (!conversation) {
      return NextResponse.json(
        { error: 'conversation not found' },
        { status: 404 },
      );
    }

    const { data, error } = await supabase
      .from('payment_proofs')
      .select(
        'message_id, amount_rs, sender_number, sender_name, classification, vision_status, order_id, created_at',
      )
      .eq('account_id', accountId)
      .eq('conversation_id', conversationId)
      .is('order_id', null)
      .eq('vision_status', 'done')
      .in('classification', ['unknown', 'payment_proof'])
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ proofs: [] });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const proofs = ((data ?? []) as PaymentProof[])
      .filter(isUnclaimedPaymentProof)
      .map((p) => ({
        message_id: p.message_id,
        amount_rs: p.amount_rs,
        sender_number: p.sender_number,
        sender_name: p.sender_name,
        created_at: p.created_at,
      }));

    return NextResponse.json({ proofs });
  } catch (error) {
    return toErrorResponse(error);
  }
}
