import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { buildConversationContext } from '@/lib/ai/context'
import {
  generateDealDescription,
  validateDealDescription,
} from '@/lib/ai/deal-description'
import { logAiUsage } from '@/lib/ai/usage'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { AiError } from '@/lib/ai/types'
import { getT } from '@/lib/i18n/translate'
import { getBusinessPhone } from '@/lib/marketing/chat-links'
import {
  buildPriceListPromptSection,
  FALLBACK_PRICES,
  getStorePrices,
} from '@/lib/store-prices'
import { createSupabasePaymentProofsStore } from '@/lib/payments/proofs-store'
import { isMissingTableError } from '@/lib/sales/db'

const t = getT('Api')

type Params = { params: Promise<{ conversationId: string }> }

/**
 * POST /api/ai/deal-description/[conversationId]  (agent+)
 *
 * Returns: { description, valid, problems, businessPhone, saved,
 *   receiptAmountRs, dealSource } — a copy-ready promo for the deal
 * just finalized in this conversation, for the agent to paste into
 * WhatsApp groups.
 *
 * Receipt grounding (Defect 1 fix): when `messageId` names the
 * payment receipt, the generator is anchored on the receipt
 * itself — its amount, when it was sent, and the order linked to
 * it when that order is consistent — instead of only on the
 * conversation's recent turns, which may already be about a LATER
 * deal (a new link for views the day after paying for likes).
 * The context itself is windowed to turns sent at or before the
 * receipt (live FAIL 1 fix): the receipt time in the prompt
 * alone is not enough, because the model can only describe a
 * deal whose turns it actually sees.
 * The linked order is AUTHORITATIVE only when it exists, is not
 * flagged for review, and its total equals the receipt amount
 * (when the amount is known); otherwise it is INCONSISTENT and
 * its service/price are never used — the model is warned off
 * them and falls back to the conversation + receipt amount. The
 * validator also checks every price against the receipt amount.
 * All grounding lookups are fail-open: a lookup error means "no
 * grounding", never a failed description. `dealSource` reports
 * what grounded the description ('linked_order' |
 * 'receipt_and_conversation' | 'conversation').
 *
 * Mirrors the summary route (same rate-limit buckets, same
 * config/context/usage handling). Differences: the BUSINESS WhatsApp
 * number is resolved from whatsapp_config via Meta (see
 * getBusinessPhone — never hardcoded, never the customer's number)
 * and goes on the last line of the description, the title is styled
 * with a fancy alphabet from the style pack, prices come from the
 * verified store list only, and the generated text is validated
 * (`validateDealDescription`) before it is shown as copy-ready — an
 * unverified price or a missing contact line comes back as
 * `problems` instead of a silent bad post. When the business number
 * cannot be resolved the description falls back to an "inbox to
 * order" footer instead of failing. The description is saved to
 * `deal_descriptions` when that table exists (fail-open: a missing
 * table means "not saved", never an error). Read-only for the
 * customer: nothing is ever sent.
 */
export async function POST(request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    // Same buckets as a draft: an agent-side generation, not a
    // customer-facing auto-reply.
    const userLimit = checkRateLimit(`ai-draft:${userId}`, RATE_LIMITS.aiDraft)
    if (!userLimit.success) return rateLimitResponse(userLimit)
    const accountLimit = checkRateLimit(
      `ai-draft-acct:${accountId}`,
      RATE_LIMITS.aiDraftAccount,
    )
    if (!accountLimit.success) return rateLimitResponse(accountLimit)

    const { conversationId } = await params
    if (!conversationId) {
      return NextResponse.json(
        { error: t('ai.conversationIdRequired') },
        { status: 400 },
      )
    }

    const body = (await request.json().catch(() => ({}))) as {
      messageId?: unknown
    }
    const messageId =
      typeof body.messageId === 'string' && body.messageId.trim()
        ? body.messageId.trim()
        : null

    // RLS scopes the SSR client to the caller's account, so a missing
    // row means "not yours / not found" either way.
    const { data: conversation, error: convErr } = await supabase
      .from('conversations')
      .select('id, contact_id')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr) {
      console.error('[ai/deal-description] conversation lookup error:', convErr)
      return NextResponse.json({ error: t('common.failedToLoadConversation') }, { status: 500 })
    }
    if (!conversation) {
      return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
    }

    // Receipt grounding (Defect 1 fix): anchor the generator on
    // the receipt itself, not only on the conversation's recent
    // turns. All lookups are fail-open — an error means "no
    // grounding", never a failed description.
    let proofAmountRs: number | null = null
    let receiptSentAt: string | null = null
    let linkedOrder: {
      serviceName: string
      quantity: number
      unitPriceRs: number
      totalRs: number
    } | null = null
    let orderInconsistent = false
    let inconsistencyReason: string | null = null
    if (messageId) {
      const proofsStore = createSupabasePaymentProofsStore(supabase)
      const proof = await proofsStore
        .findProofByMessageId(messageId)
        .catch(() => null)
      if (proof) {
        proofAmountRs =
          typeof proof.amount_rs === 'number' ? proof.amount_rs : null
        // Fallback time anchor: the proof row's created_at; the
        // receipt message's own created_at below wins when found.
        receiptSentAt = proof.created_at ?? null
      }
      // Time anchor: when the receipt message itself was sent.
      try {
        const { data: receiptMsg } = await supabase
          .from('messages')
          .select('created_at')
          .eq('id', messageId)
          .maybeSingle()
        if (receiptMsg?.created_at) receiptSentAt = receiptMsg.created_at
      } catch {
        // Keep the proof.created_at fallback (or null).
      }
      // Linked order (account-scoped, RLS client): authoritative
      // ONLY when it is not flagged for review AND its total
      // equals the receipt amount (when the amount is known).
      // Otherwise it is inconsistent — never use its service or
      // price, and warn the model off them.
      if (proof?.order_id) {
        try {
          const { data: orderRow } = await supabase
            .from('orders')
            .select(
              'service_name, quantity, unit_price_rs, total_rs, needs_review, review_reason',
            )
            .eq('id', proof.order_id)
            .eq('account_id', accountId)
            .maybeSingle()
          const row = orderRow as {
            service_name: string
            quantity: number
            unit_price_rs: number
            total_rs: number
            needs_review?: boolean | null
            review_reason?: string | null
          } | null
          if (row) {
            const consistent =
              row.needs_review !== true &&
              (proofAmountRs === null || row.total_rs === proofAmountRs)
            if (consistent) {
              linkedOrder = {
                serviceName: row.service_name,
                quantity: row.quantity,
                unitPriceRs: row.unit_price_rs,
                totalRs: row.total_rs,
              }
            } else {
              orderInconsistent = true
              inconsistencyReason =
                row.review_reason?.trim() ||
                (proofAmountRs !== null && row.total_rs !== proofAmountRs
                  ? `the linked order total (Rs ${row.total_rs}) does not match the receipt amount (Rs ${proofAmountRs})`
                  : 'the linked order is flagged for review')
            }
          }
        } catch {
          // Fail-open: no authoritative order, no warning either.
        }
      }
    }
    const hasReceiptContext =
      proofAmountRs !== null || receiptSentAt !== null || orderInconsistent
    const receipt = hasReceiptContext
      ? {
          amountRs: proofAmountRs,
          sentAt: receiptSentAt,
          orderInconsistent,
          inconsistencyReason,
        }
      : null
    const dealSource: 'linked_order' | 'receipt_and_conversation' | 'conversation' =
      linkedOrder !== null
        ? 'linked_order'
        : hasReceiptContext
          ? 'receipt_and_conversation'
          : 'conversation'

    // Business number for the footer — resolved from whatsapp_config
    // via Meta (the account's own WhatsApp Business display number),
    // never hardcoded and never the customer's number. Best-effort:
    // when it cannot be resolved the prompt falls back to an
    // "inbox to order" footer instead of failing the request.
    const businessPhone = await getBusinessPhone(supabase, accountId).catch(
      () => null,
    )

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      // Decrypt failure — surface distinctly from "not configured".
      console.error('[ai/deal-description] loadAiConfig error:', err)
      throw new AiError(t('ai.storedKeyUndecryptable'), {
        code: 'key_decrypt_failed',
        status: 400,
      })
    })
    if (!config) {
      return NextResponse.json(
        {
          error: t('ai.notConfigured'),
          code: 'ai_not_configured',
        },
        { status: 400 },
      )
    }

    // Window the context on the receipt when we know when it was
    // sent: the turns that finalized THIS deal are the ones just
    // before the payment, not the conversation's recent tail. The
    // tail alone caused live FAIL 1 (Dec 2026, Dental Clinic):
    // by Dec 9 the last 20 rows were untranscribed voice notes
    // and '۔' dots, so the model saw three dots, no service, no
    // price — and correctly replied DEAL UNCLEAR. The receipt
    // prompt section cannot substitute for the turns themselves.
    // Without a receipt time the call is unchanged (recent tail).
    const messages = await buildConversationContext(
      supabase,
      conversationId,
      undefined,
      receiptSentAt ?? undefined,
    )
    if (messages.length === 0) {
      return NextResponse.json(
        {
          error: t('ai.noMessagesToSummarise'),
          code: 'no_messages',
        },
        { status: 400 },
      )
    }

    // Verified store prices only — the model must never invent a
    // price. Best-effort: falls back to the baked-in verified list.
    const priceEntries = await getStorePrices().catch(() => FALLBACK_PRICES)
    const priceListSection = buildPriceListPromptSection(priceEntries)

    const { description, usage } = await generateDealDescription({
      config,
      messages,
      businessPhone,
      priceListSection,
      ...(linkedOrder ? { linkedOrder } : {}),
      ...(receipt ? { receipt } : {}),
    })
    if (!description) {
      return NextResponse.json(
        { error: t('ai.summaryFailed'), code: 'description_empty' },
        { status: 502 },
      )
    }

    const { valid, problems } = validateDealDescription(
      description,
      priceEntries.flatMap((e) => e.prices),
      proofAmountRs,
    )

    // Record spend on the account's BYO key, logged as a draft —
    // same surface family as the summary route. Best-effort +
    // fire-and-forget.
    try {
      void logAiUsage(supabaseAdmin(), {
        accountId,
        conversationId,
        mode: 'draft',
        provider: config.provider,
        model: config.model,
        usage,
      })
    } catch (logErr) {
      console.error('[ai/deal-description] usage log skipped:', logErr)
    }

    // Save the generated description for the agent's history.
    // Fail-open: a missing table (migration not applied yet) means
    // "not saved", never an error to the agent.
    let saved = false
    try {
      const { error: insertErr } = await supabase
        .from('deal_descriptions')
        .insert({
          account_id: accountId,
          conversation_id: conversationId,
          contact_id: conversation.contact_id,
          message_id: messageId,
          description,
          valid,
        })
      if (insertErr) {
        if (!isMissingTableError(insertErr)) {
          console.error(
            '[ai/deal-description] history insert failed:',
            insertErr,
          )
        }
      } else {
        saved = true
      }
    } catch (insertErr) {
      console.error('[ai/deal-description] history insert failed:', insertErr)
    }

    return NextResponse.json({
      description,
      valid,
      problems,
      businessPhone,
      saved,
      receiptAmountRs: proofAmountRs,
      dealSource,
    })
  } catch (err) {
    if (err instanceof AiError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      )
    }
    return toErrorResponse(err)
  }
}
