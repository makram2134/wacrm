import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { buildConversationContext } from '@/lib/ai/context'
import { retrieveKnowledge } from '@/lib/ai/knowledge'
import { generateReplyWithPool } from '@/lib/ai/key-pool'
import { buildSystemPrompt } from '@/lib/ai/defaults'
import { loadSalesKnowledge, withCombosForMessage } from '@/lib/ai/sales-knowledge'
import { buildSalesPromptSection } from '@/lib/ai/sales-prompt'
import { FALLBACK_PRICES, getStorePrices } from '@/lib/store-prices'
import { latestUserMessage } from '@/lib/ai/query'
import { maybeTranscribeLatestVoiceNote } from '@/lib/ai/draft-context'
import { logAiUsage } from '@/lib/ai/usage'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { AiError } from '@/lib/ai/types'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * POST /api/ai/draft  (agent+)
 *
 * Body: { conversation_id }
 * Returns: { draft, voice_note } — a suggested reply for the agent to
 * edit + send. `voice_note` is 'transcribed' when the latest inbound
 * was a voice note and its transcript fed the draft, 'unheard' when
 * it was a voice note that could not be transcribed (the draft then
 * falls back to the text context only), and null otherwise.
 *
 * Uses the account's configured provider/key (BYO). Read-only: it never
 * sends or stores anything, just hands text back to the composer.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    const userLimit = checkRateLimit(`ai-draft:${userId}`, RATE_LIMITS.aiDraft)
    if (!userLimit.success) return rateLimitResponse(userLimit)
    // Also cap the whole team's draws on the shared BYO provider key.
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
      console.error('[ai/draft] conversation lookup error:', convErr)
      return NextResponse.json({ error: t('common.failedToLoadConversation') }, { status: 500 })
    }
    if (!conversation) {
      return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
    }

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      // Decrypt failure — surface distinctly from "not configured".
      console.error('[ai/draft] loadAiConfig error:', err)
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

    const textMessages = await buildConversationContext(supabase, conversationId)

    // When the latest inbound is a voice note, transcribe it and draft
    // from the transcript too (Gemini accounts only — other providers
    // keep the text-only behaviour). A failed transcription never
    // fails the draft: it falls back to the text context and the
    // `voice_note: 'unheard'` flag tells the composer to say so.
    // Runs before the empty check so a voice-note-only thread — no
    // text messages at all — can still get a draft.
    const { messages, voiceNote } = await maybeTranscribeLatestVoiceNote({
      db: supabase,
      conversationId,
      config,
      messages: textMessages,
    })

    // Nothing to draft from — a brand-new thread with no customer text
    // would otherwise produce a nonsensical reply-to-nothing.
    if (messages.length === 0) {
      return NextResponse.json(
        {
          error: t('ai.noMessages'),
          code: 'no_messages',
        },
        { status: 400 },
      )
    }

    // Ground the draft in the account's knowledge base (best-effort —
    // returns [] when there's no KB or retrieval fails).
    const knowledge = await retrieveKnowledge(
      supabase,
      accountId,
      config,
      latestUserMessage(messages),
    )

    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'draft',
      knowledge,
      // A transcribed voice note is answered in English, per the
      // owner's rule — same as auto-reply.
      replyInEnglish: voiceNote === 'transcribed',
      // Sales guidance (Phase 1) — same fail-open load as auto-reply:
      // an empty result builds '' (no section), i.e. today's behaviour.
      // Combos are derived for the service the customer is asking
      // about, from the verified price list (fail-open to the baked-in
      // list when the store is unreachable).
      salesSection: buildSalesPromptSection(
        withCombosForMessage(
          await loadSalesKnowledge(supabase, accountId).catch(() => ({
            settings: null,
            bundles: [],
            objections: [],
            faqs: [],
            combos: [],
          })),
          await getStorePrices().catch(() => FALLBACK_PRICES),
          latestUserMessage(messages),
        ),
      ),
    })

    // Key-pool fallback (Feature 2, batch 8): a 429/quota failure on
    // the primary key retries the same draft with the next pool key.
    const { text, usage } = await generateReplyWithPool({
      config,
      systemPrompt,
      messages,
      db: supabase,
      accountId,
    })

    // Record spend on the account's BYO key. Best-effort + via the
    // service role (the log has no `authenticated` INSERT policy). This
    // must not fail or delay the draft the agent is waiting on, so:
    //  - the whole thing is wrapped (constructing the admin client throws
    //    if the service-role key is unset — that must not 500 the draft);
    //  - it's fire-and-forget (`void`), not awaited, so the response
    //    isn't held for a DB round-trip.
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
      console.error('[ai/draft] usage log skipped:', logErr)
    }

    return NextResponse.json({ draft: text, voice_note: voiceNote })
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
