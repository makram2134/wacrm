import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { buildConversationContext } from '@/lib/ai/context'
import { summarizeConversation } from '@/lib/ai/summary'
import { logAiUsage } from '@/lib/ai/usage'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { AiError } from '@/lib/ai/types'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

type Params = { params: Promise<{ conversationId: string }> }

/**
 * POST /api/ai/summary/[conversationId]  (agent+)
 *
 * Returns: { summary } — one short English paragraph about the
 * conversation, for the agent only: what the customer wants, whether
 * they ordered, whether they paid, and what to say/do next.
 *
 * Uses the account's configured provider/key (BYO). Read-only: it
 * never sends or stores anything — the UI shows the paragraph in a
 * panel inside the thread and it is never sent to the customer.
 * Mirrors the draft route's shape (same rate-limit buckets, same
 * config/context/usage handling); the only deliberate difference is
 * no knowledge-base retrieval — the summary is about this
 * conversation, not the business in general.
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

    // RLS scopes the SSR client to the caller's account, so a missing
    // row means "not yours / not found" either way.
    const { data: conversation, error: convErr } = await supabase
      .from('conversations')
      .select('id')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr) {
      console.error('[ai/summary] conversation lookup error:', convErr)
      return NextResponse.json({ error: t('common.failedToLoadConversation') }, { status: 500 })
    }
    if (!conversation) {
      return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
    }

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      // Decrypt failure — surface distinctly from "not configured".
      console.error('[ai/summary] loadAiConfig error:', err)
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

    // Key-pool fallback (Feature 2, batch 8): a 429/quota failure on
    // the primary key retries the same summary with the next pool key.
    const { summary, usage } = await summarizeConversation({
      config,
      messages,
      db: supabase,
      accountId,
    })
    if (!summary) {
      return NextResponse.json(
        { error: t('ai.summaryFailed'), code: 'summary_empty' },
        { status: 502 },
      )
    }

    // Record spend on the account's BYO key. The ai_usage_log mode
    // CHECK allows only 'auto_reply' | 'draft' (migration 033), so a
    // summary is logged as a draft — same surface family (an
    // agent-side generation, not a customer-facing reply). Best-effort
    // + fire-and-forget, exactly like the draft route.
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
      console.error('[ai/summary] usage log skipped:', logErr)
    }

    return NextResponse.json({ summary })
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
