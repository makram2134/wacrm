import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { buildConversationContext } from '@/lib/ai/context'
import { generateReplyWithPool } from '@/lib/ai/key-pool'
import { buildSmartReplyPrompt, parseSmartReplies } from '@/lib/ai/smart-replies'
import { latestUserMessage } from '@/lib/ai/query'
import { logAiUsage } from '@/lib/ai/usage'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { AiError } from '@/lib/ai/types'
import {
  FALLBACK_PRICES,
  buildPriceListPromptSection,
  getStorePrices,
} from '@/lib/store-prices'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * POST /api/ai/smart-replies  (agent+)
 *
 * Body: { conversation_id }
 * Returns: { suggestions: string[] } — up to 3 short reply
 * suggestions for the agent to pick from, edit and send.
 *
 * Agent-side only: this route NEVER sends anything to the customer.
 * Uses the account's configured provider/key (BYO), same buckets as
 * a draft. Prices in the suggestions come only from the verified
 * price list passed as context — the model is told not to invent
 * any. If parsing yields fewer than 3, what exists is returned;
 * nothing is ever padded with invented text.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    const userLimit = checkRateLimit(`ai-draft:${userId}`, RATE_LIMITS.aiDraft)
    if (!userLimit.success) return rateLimitResponse(userLimit)
    const accountLimit = checkRateLimit(
      `ai-draft-acct:${accountId}`,
      RATE_LIMITS.aiDraftAccount,
    )
    if (!accountLimit.success) return rateLimitResponse(accountLimit)

    const body = await request.json().catch(() => null)
    const conversationId =
      body && typeof body.conversation_id === 'string' ? body.conversation_id : ''
    if (!conversationId) {
      return NextResponse.json(
        { error: t('ai.conversationIdRequired') },
        { status: 400 },
      )
    }

    // RLS scopes the SSR client to the caller's account, so a missing
    // row means "not yours / not found" either way.
    const { data: conversation, error: convErr } = await supabase
      .from('conversations')
      .select('id')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr) {
      console.error('[ai/smart-replies] conversation lookup error:', convErr)
      return NextResponse.json({ error: t('common.failedToLoadConversation') }, { status: 500 })
    }
    if (!conversation) {
      return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
    }

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      console.error('[ai/smart-replies] loadAiConfig error:', err)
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
          error: t('ai.noMessages'),
          code: 'no_messages',
        },
        { status: 400 },
      )
    }

    // Verified prices only, so the suggestions never invent one.
    const serviceContext = buildPriceListPromptSection(
      await getStorePrices().catch(() => FALLBACK_PRICES),
    )
    const prompt = buildSmartReplyPrompt({
      latestCustomerMessage: latestUserMessage(messages),
      recentMessages: messages,
      serviceContext,
    })

    // The suggestions are a draft-style generation, not an auto-reply:
    // no system prompt, no handoff sentinel — the model answers the
    // prompt directly with one suggestion per line. Key-pool fallback
    // (Feature 2, batch 8): a 429/quota failure retries with the next key.
    const { text, usage } = await generateReplyWithPool({
      config,
      systemPrompt:
        'You are a helpful assistant that writes short WhatsApp reply suggestions for a customer-service agent.',
      messages: [{ role: 'user', content: prompt }],
      db: supabase,
      accountId,
    })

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
      console.error('[ai/smart-replies] usage log skipped:', logErr)
    }

    return NextResponse.json({ suggestions: parseSmartReplies(text) })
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
