import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledge } from './knowledge'
import { generateReply } from './generate'
import { buildSystemPrompt } from './defaults'
import { buildHandoffSummary } from './handoff'
import { logAiUsage } from './usage'
import { latestInboundMessage, latestUserMessage } from './query'
import { loadSalesKnowledge, withCombosForMessage } from './sales-knowledge'
import { buildSalesPromptSection } from './sales-prompt'
import { loadCustomerOpenOrders } from '@/lib/orders/tracking'
import { transcribeVoiceNote } from './transcribe'
import { detectCustomerLanguage } from './language'
import {
  FALLBACK_PRICES,
  buildPriceListPromptSection,
  getStorePrices,
} from '@/lib/store-prices'
import { isSupportConversation } from './support'
import {
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send'
import { sendTypingIndicator } from '@/lib/whatsapp/meta-api'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'

/**
 * Fallback reply for a pinned-on chat when the model answers with
 * only the [[HANDOFF]] marker (empty text after stripping). The user
 * ordered the bot to keep replying here, so instead of handing off
 * we ask what exactly they need and point at the website — never
 * inventing an answer (or a price).
 */
export const PINNED_ON_HANDOFF_FALLBACK =
  'Ji, batayein aapko exactly kya chahiye? Apni requirement tafseel se batayein, ya hamari website par services dekh lein: https://ah-vision-store.vercel.app/'

/**
 * Sent when a customer's voice note could not be transcribed (download
 * failed, Gemini error, empty transcript). English, per the owner's
 * rule that voice notes are always answered in English. Asks the
 * customer to type the message instead — the bot is NOT pausing here.
 */
export const VOICE_TRANSCRIPTION_FALLBACK =
  "Sorry, I couldn't hear your voice note. Could you please type your message here?"

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
  /** Meta's wamid of the customer message we're replying to. When set,
   *  a typing indicator (which also marks it read) is shown while the
   *  reply is generated. Optional so older callers keep working. */
  inboundMessageId?: string
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - a human agent is assigned (they own the thread) — except in
 *     support mode or a pinned-on chat, where the bot is the
 *     designated responder
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - there's nothing to reply to
 *
 * There is deliberately NO per-conversation reply cap any more: the
 * cap (`auto_reply_max_per_conversation`, formerly 3, then 10) was
 * removed 2026-12-07 — when the toggle is ON for a chat the bot
 * answers every inbound, even 24 hours straight. `ai_reply_count`
 * is still incremented per reply, for observability only. The
 * account-wide rate limit below and the [[HANDOFF]] path (the model
 * still pauses the bot when unsure — EXCEPT in a pinned-on chat,
 * where a handoff never pauses the bot; see below) are the
 * remaining brakes.
 *
 * Per-chat AI toggle (see `./toggle`): a conversation the user pinned
 * ON (`conversations.ai_autoreply_override`, migration 063) lifts the
 * same two gates Support mode lifts — the account-wide stand-down
 * for message-level automations and the "human owns this thread"
 * assignment gate — so Gemini can converse there while every other
 * conversation behaves exactly as before. The webhook likewise skips
 * the content-level automation triggers for pinned-on conversations,
 * so the keyword automations can't double-reply next to the bot.
 * The override lookup is best-effort and fail-open: a missing column
 * (migration 063 not applied yet) or a failed lookup means "not
 * pinned on", i.e. today's behaviour — never a crash, never a
 * silent kill of auto-reply everywhere.
 *
 * Support mode (see `./support`): a contact tagged "Support" is in an
 * AI support chat. The two gates that normally keep the bot quiet —
 * the account-wide stand-down for message-level automations and the
 * "human owns this thread" assignment gate — do not apply there, so
 * Gemini can converse. Every other gate still applies, and the
 * webhook skips the content-level automation triggers for support
 * contacts so nothing double-replies next to the bot.
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
  } = args

  try {
    const db = supabaseAdmin()

    const config = await loadAiConfig(db, accountId)
    if (!config || !config.autoReplyEnabled) return

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) return

    // Support mode: a contact tagged "Support" is in an AI support chat
    // (started by tapping Support in the welcome menu). The bot is the
    // designated responder there, so the two gates that normally keep
    // it quiet do not apply — the account-wide stand-down below, and
    // the assignment gate (the Inbound Tag & Route automation assigns
    // every thread to a human). Fail-open: a failed lookup means "not
    // support", i.e. today's behaviour. A human can still take over
    // mid-chat via `ai_autoreply_disabled`.
    const supportMode = await isSupportConversation(db, accountId, contactId)

    // Per-chat toggle: the user pinned AI ON for this conversation
    // (inbox header switch / Resume AI). Lifts the same two gates as
    // support mode. Fail-open like the support lookup above.
    const aiOverride = await isAiOverrideEnabled(db, conversationId)
    const gateLifted = supportMode || aiOverride

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer — unless this is a support
    // chat or a pinned-on chat, where the webhook already suppressed
    // those automations and the bot is the responder. (Relationship
    // triggers like `first_inbound_message` don't count — they're not
    // per-message auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1)
    if (!gateLifted && autoResponders && autoResponders.length > 0) return

    if (conv.assigned_agent_id && !gateLifted) return // a human owns this thread
    if (conv.ai_autoreply_disabled) return // handed off / turned off here

    const messages = await buildConversationContext(db, conversationId)

    // A voice note carries no text, so the context builder excluded it
    // — without this the bot would reply to stale text, or stay silent
    // when a voice note is the customer's first message. If the inbound
    // is a voice note, transcribe it with Gemini and treat the
    // transcript as the latest user turn. Only Gemini accounts can
    // transcribe (the native Gemini API); other providers keep today's
    // behaviour — the voice note is simply not answered.
    // The transcription itself runs after the rate-limit check below,
    // so a throttled account never burns the shared key on it.
    const isGemini =
      config.provider === 'openai_compatible' &&
      (config.baseUrl ?? '').includes('generativelanguage.googleapis.com')
    let pendingVoice: {
      mediaUrl: string
      mediaType: string | null
    } | null = null
    if (isGemini) {
      const latestInbound = await latestInboundMessage(
        db,
        conversationId,
        inboundMessageId,
      )
      if (
        latestInbound?.content_type === 'audio' &&
        latestInbound.media_url &&
        !latestInbound.content_text?.trim()
      ) {
        pendingVoice = {
          mediaUrl: latestInbound.media_url,
          mediaType: latestInbound.media_type,
        }
      }
    }
    if (messages.length === 0 && !pendingVoice) return

    // Account-wide throttle on the shared BYO key. This bounds a burst
    // across many threads (a marketing blast landing 200 replies at
    // once) so we never run the owner's key past the provider's rate
    // limit — it is the remaining brake now the per-conversation cap
    // is removed. Over the limit → skip the auto-reply; the inbound
    // still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount,
    )
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`,
      )
      return
    }

    // Every gate has passed — we're committed to attempting a reply, so
    // show the customer "typing…" (and mark their message read) while the
    // retrieval + LLM round trips run. Meta clears the indicator after
    // 25 s or when our reply lands, whichever is first, so there's
    // nothing to undo on the handoff / no-text path. Strictly
    // best-effort: a failed indicator must never cost us the reply.
    if (inboundMessageId) {
      await showTypingIndicator(db, accountId, inboundMessageId)
    }

    // Transcribe the pending voice note now that we're committed.
    // Success → the transcript becomes the latest user turn, and the
    // reply is in English (owner's rule for voice notes). Failure →
    // send the fixed "couldn't hear it, please type" reply instead of
    // calling the model on nothing.
    let voiceNote = false
    let voiceFallback = false
    if (pendingVoice) {
      try {
        const transcript = await transcribeVoiceNote({
          apiKey: config.apiKey,
          model: config.model,
          baseUrl: config.baseUrl,
          audioUrl: pendingVoice.mediaUrl,
          mimeType: pendingVoice.mediaType || 'audio/ogg',
        })
        messages.push({ role: 'user', content: `[Voice message] ${transcript}` })
        voiceNote = true
      } catch (err) {
        console.error('[ai auto-reply] voice transcription failed:', err)
        voiceFallback = true
      }
    }
    if (messages.length === 0 && !voiceFallback) return

    // Ground the reply in the account's knowledge base (best-effort).
    const knowledge = voiceFallback
      ? []
      : await retrieveKnowledge(
          db,
          accountId,
          config,
          latestUserMessage(messages),
        )

    // Verified store prices only — the model must never invent a
    // price (it once quoted TikTok Likes 1K at PKR 120; the real
    // price is Rs 150). Best-effort: `getStorePrices` falls back to
    // the baked-in verified list when the store is unreachable, and
    // even a throw here must not cost the customer their reply.
    // The same list drives the combo suggestions below.
    const priceEntries = await getStorePrices().catch(() => FALLBACK_PRICES)

    // Sales guidance (Phase 1) — discounts, bundles, objections,
    // FAQs, combos from the account's own sales data. Best-effort
    // and fail-open: `loadSalesKnowledge` never throws, and an
    // empty result builds '' (no section), i.e. today's behaviour.
    // Combos are derived for the service the customer is asking
    // about, so the model can suggest a related add-on.
    const salesKnowledge = withCombosForMessage(
      await loadSalesKnowledge(db, accountId).catch(() => ({
        settings: null,
        bundles: [],
        objections: [],
        faqs: [],
        combos: [],
      })),
      priceEntries,
      latestUserMessage(messages),
    )

    // The contact's open orders (Phase 2, feature 6) — real rows so
    // the model answers order-status questions from verified data
    // instead of inventing an order. Fail-open to [] on any error:
    // a missing orders/wallet column or a failed lookup must never
    // cost the customer their reply.
    const customerOrders = await loadCustomerOpenOrders(
      db,
      accountId,
      contactId,
    ).catch(() => [])

    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
      replyInEnglish: voiceNote,
      priceList: buildPriceListPromptSection(priceEntries),
      salesSection: buildSalesPromptSection({
        ...salesKnowledge,
        customerOrders,
      }),
      // Text messages: reply in the customer's own language (Roman
      // Urdu/Hinglish or English). Voice notes stay English — the
      // `replyInEnglish` flag above overrides this instruction.
      replyLanguage: voiceNote
        ? undefined
        : detectCustomerLanguage(latestUserMessage(messages)),
    })

    // Voice-note fallback: nothing to answer from, so skip the model
    // and send the fixed reply. The handoff path below is bypassed —
    // the bot is NOT pausing, it is asking for the message in text.
    let replyText: string
    if (voiceFallback) {
      replyText = VOICE_TRANSCRIPTION_FALLBACK
    } else {
      const { text, handoff, usage } = await generateReply({
        config,
        systemPrompt,
        messages,
      })

      // Record token spend on the account's BYO key. Fire-and-forget so it
      // never adds latency to the customer-facing send: `logAiUsage`
      // swallows its own errors, so the floating promise can't reject.
      // Logged regardless of handoff — the provider call happened either
      // way.
      void logAiUsage(db, {
        accountId,
        conversationId,
        mode: 'auto_reply',
        provider: config.provider,
        model: config.model,
        usage,
      })

      replyText = text
      // The model can't (or shouldn't) answer — normally that means stop
      // auto-replying on this thread and hand it to a human. EXCEPT in a
      // pinned-on chat: the user explicitly ordered the bot to keep
      // replying here, so a [[HANDOFF]] (or an empty reply) must NOT
      // pause the bot, clear the pin, assign a handoff agent, or write
      // a handoff summary — that is what turned the toggle off after
      // one reply on 2026-12-07 and let the content automations
      // double-reply on later messages (the webhook only suppresses
      // them while the pin holds). Instead the stripped text (when
      // there is one) goes out through the normal send path below;
      // when the reply is only the marker, send the fallback asking
      // what exactly they need. Support-mode chats keep today's
      // handoff behaviour — only the explicit per-chat pin overrides it.
      if (handoff || !text) {
        if (aiOverride) {
          replyText = text || PINNED_ON_HANDOFF_FALLBACK
        } else {
          // The model can't (or shouldn't) answer — stop auto-replying on
          // this thread and hand it to a human. We (a) pause the bot here
          // (sticky until re-enabled) and clear the per-chat toggle pin,
          // so the pin can never resurrect the bot after a handoff, (b)
          // route the conversation to the configured handoff agent — null
          // leaves it in the shared queue — and (c) leave a short internal
          // note so whoever picks it up has context. Assigning fires the
          // `on_conversation_assigned` trigger, which notifies the agent.
          const summary = buildHandoffSummary({
            messages,
            replyCount: conv.ai_reply_count ?? 0,
          })
          await db
            .from('conversations')
            .update({
              ai_autoreply_disabled: true,
              ai_autoreply_override: false,
              ai_handoff_summary: summary,
            })
            .eq('id', conversationId)
          // Only set the assignee when a target is configured AND the thread
          // isn't already owned — never stomp an existing human assignment.
          if (config.handoffAgentId) {
            await db
              .from('conversations')
              .update({ assigned_agent_id: config.handoffAgentId })
              .eq('id', conversationId)
              .is('assigned_agent_id', null)
          }
          return
        }
      }
    }

    if (
      inboundMessageId &&
      (await hasNewerInbound(db, conversationId, inboundMessageId))
    ) {
      return
    }

    // Atomically bump the reply counter, with a last-moment guard: if
    // a human took over (or the bot was paused) between the eligibility
    // checks above and this send, the UPDATE matches no row and we
    // skip the send. The counter is observability only now — the
    // per-conversation reply cap was removed, so there is no slot to
    // claim and no "last slot" to lose a race for. `allow_assigned`
    // mirrors the gate-lifting above: in support-mode and pinned-on
    // chats an assignment must not mute the bot.
    const { data: bumped, error: bumpErr } = await db.rpc(
      'bump_ai_reply_count',
      {
        conversation_id: conversationId,
        allow_assigned: gateLifted,
      },
    )
    if (bumpErr) {
      // Fail-OPEN on a real error (vs. losing the takeover race below):
      // the counter is observability only, so a missing function —
      // e.g. migration 063 not applied yet — must not cost the
      // customer their reply. Log it loudly: a silent return makes
      // "auto-reply never fires" undiagnosable, and a missing bump
      // means the count stops advancing.
      console.error(
        '[ai auto-reply] bump_ai_reply_count failed (sending anyway):',
        bumpErr,
      )
    } else if (bumped !== true) {
      return
    }

    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text: replyText,
      aiGenerated: true,
    })
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err)
  }
}

/**
 * Whether the user pinned AI auto-reply ON for this conversation
 * (`conversations.ai_autoreply_override`, migration 063) — the
 * per-chat toggle in the inbox thread header.
 *
 * Read as its own best-effort query, separate from the conversation
 * row the dispatcher loads: if migration 063 isn't applied yet the
 * column doesn't exist and a combined select would error out and
 * kill auto-reply everywhere. A failed lookup (or a missing column)
 * means "not pinned on", i.e. today's behaviour. Never throws, so it
 * can be called on the webhook's hot path as well as here.
 */
export async function isAiOverrideEnabled(
  db: SupabaseClient,
  conversationId: string,
): Promise<boolean> {
  try {
    const { data, error } = await db
      .from('conversations')
      .select('ai_autoreply_override')
      .eq('id', conversationId)
      .maybeSingle()
    if (error || !data) return false
    return data.ai_autoreply_override === true
  } catch (err) {
    console.warn(
      '[ai auto-reply] override lookup failed, treating as not pinned on:',
      err,
    )
    return false
  }
}

async function hasNewerInbound(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  inboundMessageId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('message_id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(1)
  if (error || !data || data.length === 0) return false
  return data[0].message_id !== inboundMessageId
}

/**
 * Best-effort "typing…" for the inbound we're about to answer. Swallows
 * every failure (no WhatsApp config, bad token, Meta 4xx) with a warning
 * — the indicator is cosmetic, the reply is not.
 */
async function showTypingIndicator(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  inboundMessageId: string,
): Promise<void> {
  try {
    const { phoneNumberId, accessToken } = await loadAccountMetaCredentials(
      db,
      accountId,
    )
    await sendTypingIndicator({
      phoneNumberId,
      accessToken,
      messageId: inboundMessageId,
    })
  } catch (err) {
    console.warn('[ai auto-reply] typing indicator failed (continuing):', err)
  }
}
