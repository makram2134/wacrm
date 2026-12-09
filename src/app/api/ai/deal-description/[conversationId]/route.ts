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
import { isMissingTableError } from '@/lib/sales/db'

const t = getT('Api')

type Params = { params: Promise<{ conversationId: string }> }

/**
 * POST /api/ai/deal-description/[conversationId]  (agent+)
 *
 * Returns: { description, valid, problems, businessPhone, saved } —
 * a copy-ready promo for the deal just finalized in this
 * conversation, for the agent to paste into WhatsApp groups.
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

    const messages = await buildConversationContext(supabase, conversationId)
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
