import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { logAiUsage } from '@/lib/ai/usage'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { AiError } from '@/lib/ai/types'
import {
  translateCustomerMessage,
  validateTranslateInput,
} from '@/lib/team/agent-translate'

/**
 * POST /api/team/translate — translate one customer message into
 * the agent's language, on demand (inbox button, never automatic).
 * Body: { text, target_language: "ur" | "en" }.
 * Returns { translation, target_language }.
 *
 * Reuses the account's configured provider via `generateReply`
 * (same path as the AI summary/draft routes) — no new provider.
 * Logged as a 'draft' usage entry, same as the summary route
 * (ai_usage_log only allows 'auto_reply' | 'draft').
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
    const validated = validateTranslateInput(body)
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 },
      )
    }

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      console.error('[team/translate] loadAiConfig error:', err)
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

    const { translation, targetLanguage, usage } = await translateCustomerMessage({
      config,
      text: validated.input.text,
      targetLanguage: validated.input.targetLanguage,
    })
    if (!translation) {
      return NextResponse.json(
        { error: 'translation came back empty', code: 'translation_empty' },
        { status: 502 },
      )
    }

    // Record spend on the account's BYO key. The ai_usage_log mode
    // CHECK allows only 'auto_reply' | 'draft' (migration 033), so a
    // translation is logged as a draft — same surface family (an
    // agent-side generation, not a customer-facing reply).
    // Best-effort + fire-and-forget, exactly like the summary route.
    try {
      void logAiUsage(supabaseAdmin(), {
        accountId,
        conversationId: null,
        mode: 'draft',
        provider: config.provider,
        model: config.model,
        usage,
      })
    } catch (logErr) {
      console.error('[team/translate] usage log skipped:', logErr)
    }

    return NextResponse.json({
      translation,
      target_language: targetLanguage,
    })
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
