import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { loadAiConfig } from '@/lib/ai/config';
import { buildConversationContext } from '@/lib/ai/context';
import { extractPaymentOrderWithAi } from '@/lib/ai/payment-order-extraction';
import { logAiUsage } from '@/lib/ai/usage';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { AiError } from '@/lib/ai/types';
import { FALLBACK_PRICES, getStorePrices } from '@/lib/store-prices';
import {
  createOrderFromOwnerConfirmedPayment,
  createSupabasePaymentOrderStore,
} from '@/lib/orders/create-from-payment';
import {
  createSupabaseDealMirrorStore,
  mirrorOrderToDeal,
} from '@/lib/orders/deal-mirror';
import { emitOpsEvent } from '@/lib/ops/outbound-events';
import type { PaymentProof } from '@/lib/payments/proofs-store';

/**
 * POST /api/payments/confirm-order (agent+)
 *
 * The owner's click on a payment message: "Send to AI to confirm
 * this order". Body: { message_id } — the WhatsApp message id of
 * the payment screenshot. The AI reads the conversation, the deal
 * is validated against the verified store price list only, and
 * the order is created exactly like New Order in /orders
 * (status `order_placed`, screenshot attached as proof).
 *
 * This route is the ONLY trigger: nothing is created when the
 * screenshot arrives — the webhook only flags it. Payment is
 * NEVER auto-confirmed here: the order stays `order_placed`
 * until the owner confirms payment through the existing banner
 * flow. An unclear deal (or an amount that does not match a
 * verified price) still creates the order, as `needs_review`
 * with the reason on it — never a guessed order.
 *
 * Returns (201 when an order was created, 200 when the proof was
 * already linked to an order):
 *   { outcome: 'created' | 'needs_review' | 'already_created',
 *     order, reviewCode, reviewDetail, dealSource, aiAvailable }
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    // Same buckets as a draft: an agent-side generation, not a
    // customer-facing auto-reply.
    const userLimit = checkRateLimit(`ai-draft:${userId}`, RATE_LIMITS.aiDraft);
    if (!userLimit.success) return rateLimitResponse(userLimit);
    const accountLimit = checkRateLimit(
      `ai-draft-acct:${accountId}`,
      RATE_LIMITS.aiDraftAccount,
    );
    if (!accountLimit.success) return rateLimitResponse(accountLimit);

    const body = (await request.json().catch(() => ({}))) as {
      message_id?: unknown;
    };
    const messageId =
      typeof body.message_id === 'string' && body.message_id.trim()
        ? body.message_id.trim()
        : null;
    if (!messageId) {
      return NextResponse.json(
        { error: 'message_id is required' },
        { status: 400 },
      );
    }

    // The proof row must belong to this account — a missing row
    // means "not yours / not found" either way.
    const { data: proofRow, error: proofError } = await supabase
      .from('payment_proofs')
      .select('*')
      .eq('message_id', messageId)
      .maybeSingle();
    if (proofError) {
      return NextResponse.json(
        { error: proofError.message },
        { status: 500 },
      );
    }
    const proof = proofRow as PaymentProof | null;
    if (!proof || proof.account_id !== accountId) {
      return NextResponse.json(
        { error: 'payment proof not found' },
        { status: 404 },
      );
    }
    // Vision explicitly said "not a payment" — the owner clicked
    // a non-payment image (or a stale label). Refuse rather than
    // create an order from it. Vision-pending/failed rows still
    // proceed: the owner's click is the authority that this IS a
    // payment, and the deal then comes from the chat.
    if (proof.classification === 'other') {
      return NextResponse.json(
        {
          error: 'this image is not a payment screenshot',
          code: 'not_a_payment_screenshot',
        },
        { status: 400 },
      );
    }

    // Chat context for the deal extraction. Fail-open: an
    // unreadable chat still creates the order (as needs-review
    // with an unknown deal) instead of failing the click.
    const messages = await buildConversationContext(
      supabase,
      proof.conversation_id,
    ).catch((err) => {
      console.error(
        '[payments/confirm-order] conversation context failed (proceeding without it):',
        err,
      );
      return [];
    });

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      // Decrypt failure — surface distinctly from "not configured".
      console.error('[payments/confirm-order] loadAiConfig error:', err);
      throw new AiError('stored AI key could not be decrypted', {
        code: 'key_decrypt_failed',
        status: 400,
      });
    });
    const aiAvailable = config !== null;

    // Verified store prices only — the model must never invent a
    // price. Best-effort: falls back to the baked-in verified list.
    const priceEntries = await getStorePrices().catch(() => FALLBACK_PRICES);

    // AI deal extraction, with usage logging like the draft route.
    // Any failure falls back to the deterministic chat matcher
    // inside the service — the click still creates the order.
    let aiDeal = null;
    if (config) {
      try {
        const extracted = await extractPaymentOrderWithAi({
          config,
          messages,
          priceEntries,
          amountRs: proof.amount_rs ?? null,
        });
        aiDeal = extracted.deal;
        try {
          void logAiUsage(supabaseAdmin(), {
            accountId,
            conversationId: proof.conversation_id,
            mode: 'draft',
            provider: config.provider,
            model: config.model,
            usage: extracted.usage,
          });
        } catch (logErr) {
          console.error(
            '[payments/confirm-order] usage log skipped:',
            logErr,
          );
        }
      } catch (err) {
        console.error(
          '[payments/confirm-order] AI extraction failed (falling back to chat matching):',
          err,
        );
      }
    }

    const store = createSupabasePaymentOrderStore(supabase, accountId);
    const result = await createOrderFromOwnerConfirmedPayment(
      store,
      {
        accountId,
        userId,
        proof,
        messages,
        aiDeal,
      },
      { priceEntries },
    );

    // Side effects, best-effort — never block the order. Clean
    // orders mirror into the Sales Pipeline like a manual order;
    // needs-review orders do not (a placeholder-service deal
    // would be noise). Both emit order.created so ops sees them.
    if (result.outcome === 'created') {
      try {
        await mirrorOrderToDeal(createSupabaseDealMirrorStore(supabase), {
          accountId,
          userId,
          order: result.order,
        });
      } catch (err) {
        console.error(
          '[payments/confirm-order] deal mirror failed (order kept):',
          err,
        );
      }
    }
    if (result.outcome === 'created' || result.outcome === 'needs_review') {
      try {
        await emitOpsEvent(supabase, accountId, 'order.created', {
          order_id: result.order.id,
          contact_id: result.order.contact_id,
          service_name: result.order.service_name,
          quantity: result.order.quantity,
          total_rs: result.order.total_rs,
          status: 'order_placed',
          needs_review: result.outcome === 'needs_review',
        });
      } catch (err) {
        console.error(
          '[payments/confirm-order] ops webhook emit failed (order kept):',
          err,
        );
      }
    }

    return NextResponse.json(
      {
        outcome: result.outcome,
        order: result.order,
        reviewCode: result.reviewCode,
        reviewDetail: result.reviewDetail,
        dealSource: result.dealSource,
        aiAvailable,
      },
      { status: result.outcome === 'already_created' ? 200 : 201 },
    );
  } catch (err) {
    if (err instanceof AiError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      );
    }
    return toErrorResponse(err);
  }
}
