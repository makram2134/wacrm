import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { buildConversationContext } from '@/lib/ai/context'
import { logAiUsage } from '@/lib/ai/usage'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { AiError } from '@/lib/ai/types'
import {
  summarizeChatOneLine,
  validateTeamSummaryInput,
} from '@/lib/team/chat-summary'

/**
 * POST /api/team/summary — one-line summary of a chat, on demand
 * (team agent taking over a long thread). Body:
 * { conversation_id }. Returns { summary }.
 *
 * Team-scoped variant of POST /api/ai/summary/[conversationId]:
 * same rate-limit buckets, config/context/usage handling, but the
 * output is exactly one line instead of the four-point paragraph.
 * Read-only: never sends or stores anything — the UI shows the
 * line in a panel inside the thread and it is never sent to the
 * customer.
 */
export async function POST(request: Request) {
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

    const body = await request.json().catch(() => null)
    const validated = validateTeamSummaryInput(body)
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 },
      )
    }
    const conversationId = validated.conversationId

    // RLS scopes the SSR client to the caller's account, so a missing
    // row means "not yours / not found" either way.
    const { data: conversation, error: convErr } = await supabase
      .from('conversations')
      .select('id')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr) {
      console.error('[team/summary] conversation lookup error:', convErr)
      return NextResponse.json(
        { error: 'failed to load conversation' },
        { status: 500 },
      )
    }
    if (!conversation) {
      return NextResponse.json(
        { error: 'conversation not found' },
        { status: 404 },
      )
    }

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      console.error('[team/summary] loadAiConfig error:', err)
      throw new AiError('stored AI key could not be read', {
        code: 'key_decrypt_failed',
        status: 400,
      })
    })
    if (!config) {
      return NextResponse.json(
        { error: 'AI is not configured for this account', code: 'ai_not_configured' },
        { status: 400 },
      )
    }

    const messages = await buildConversationContext(supabase, conversationId)
    if (messages.length === 0) {
      return NextResponse.json(
        { error: 'no messages to summarise', code: 'no_messages' },
        { status: 400 },
      )
    }

    const { summary, usage } = await summarizeChatOneLine({ config, messages })
    if (!summary) {
      return NextResponse.json(
        { error: 'summary came back empty', code: 'summary_empty' },
        { status: 502 },
      )
    }

    // Record spend on the account's BYO key. The ai_usage_log mode
    // CHECK allows only 'auto_reply' | 'draft' (migration 033), so a
    // summary is logged as a draft — same surface family (an
    // agent-side generation, not a customer-facing reply).
    // Best-effort + fire-and-forget, exactly like the summary route.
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
      console.error('[team/summary] usage log skipped:', logErr)
    }

    return NextResponse.json({ summary })
  } catch (error) {
    if (error instanceof AiError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status },
      )
    }
    return toErrorResponse(error)
  }
}
