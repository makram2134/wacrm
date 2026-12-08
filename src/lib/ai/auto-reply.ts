import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledge } from './knowledge'
import { runHeadTask } from './hierarchy'
import { loadKeyPool, geminiPoolKeys } from './key-pool'
import { loadChatVoiceMode, decideVoiceReply } from './voice-mode'
import {
  resolveTtsVoice,
  synthesizeVoiceWithFallback,
  TTS_AI_UNAVAILABLE_CODE,
  TTS_AI_UNAVAILABLE_MESSAGE,
  type TtsStorage,
  type TtsSynthesisResult,
  type VoiceSettingsRow,
} from '@/lib/experience/tts'
import type { AiConfig } from './types'
import type { PoolKey } from './key-pool'
import { isMissingColumnError } from '@/lib/sales/db'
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
  engineSendMedia,
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send'
import {
  findServiceProof,
  isProofRequest,
  matchProofService,
  proofCaption,
  proofInstructionForSystemPrompt,
  type ServiceProof,
} from './proof-sending'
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
    // Success → the transcript becomes the latest user turn. The
    // reply follows the customer's own language (Feature 3, batch 8:
    // Hindi → Hindi, English → English, Hinglish → Hinglish) — this
    // SUPERSEDES the old standing rule that voice-note replies stay
    // English. Failure → send the fixed "couldn't hear it, please
    // type" reply instead of calling the model on nothing.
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

    // Automatic proof sending (AI automation batch, Feature 4) — the
    // customer asked about a service AND asked for proof. Detection
    // runs on the latest user turn (a voice transcript included) and
    // NEVER matches a payment confirmation: `isProofRequest`
    // excludes PAYMENT_CONFIRMATION_RE, so a "payment kar di,
    // screenshot bhej di" message can never be consumed or
    // reclassified here — it stays on the payment flow. The lookup
    // is fail-open (no proof found → null) and the model is told
    // either way, so the reply stays consistent with what is sent.
    // Skipped when the voice note could not be transcribed — there
    // is no text to match on, and the fixed fallback reply goes out
    // instead.
    let proofService: ReturnType<typeof matchProofService> = null
    let proofToSend: ServiceProof | null = null
    if (!voiceFallback && isProofRequest(latestUserMessage(messages))) {
      proofService = matchProofService(
        latestUserMessage(messages),
        priceEntries,
      )
      if (proofService) {
        proofToSend = await findServiceProof(db, accountId, proofService)
      }
    }

    let systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
      priceList: buildPriceListPromptSection(priceEntries),
      salesSection: buildSalesPromptSection({
        ...salesKnowledge,
        customerOrders,
        // SMM manual-order workflow (Feature 9): only when this
        // customer actually has a payment-confirmed order does the
        // model ask for the service link.
        collectServiceLink: customerOrders.some(
          (o) => o.status === 'payment_done',
        ),
      }),
      // Reply in the customer's own language — text AND voice notes
      // alike (Feature 3, batch 8). The old "voice notes stay
      // English" rule is superseded: `replyInEnglish` is no longer
      // set here, and the transcript's language drives the reply.
      replyLanguage: detectCustomerLanguage(latestUserMessage(messages)),
    })
    if (proofService) {
      systemPrompt +=
        '\n\n' + proofInstructionForSystemPrompt({
          service: proofService,
          proof: proofToSend,
        })
    }

    // The key pool, loaded once for this dispatch: the head run
    // below and the voice synthesis after it share it.
    const poolKeys = await loadKeyPool(db, accountId)

    // Voice-note fallback: nothing to answer from, so skip the model
    // and send the fixed reply. The handoff path below is bypassed —
    // the bot is NOT pausing, it is asking for the message in text.
    let replyText: string
    if (voiceFallback) {
      replyText = VOICE_TRANSCRIPTION_FALLBACK
    } else {
      // HEAD → MANAGER → AGENT (Feature 2, batch 8): the head routes
      // this reply to the owning domain manager's agent, which runs
      // it with its own key and its own ONE instruction. No hierarchy
      // configured → head-direct through the shared pool helper
      // (today's behaviour, unchanged).
      const {
        text,
        handoff,
        usage,
        provider: answerProvider,
        model: answerModel,
      } = await runHeadTask({
        config,
        systemPrompt,
        messages,
        db,
        accountId,
        poolKeys,
      })

      // Record token spend on the account's BYO key. Fire-and-forget so it
      // never adds latency to the customer-facing send: `logAiUsage`
      // swallows its own errors, so the floating promise can't reject.
      // Logged regardless of handoff — the provider call happened either
      // way. Attributed to the key that actually answered (an agent's
      // key may be a different provider/model than the primary).
      void logAiUsage(db, {
        accountId,
        conversationId,
        mode: 'auto_reply',
        provider: answerProvider ?? config.provider,
        model: answerModel ?? config.model,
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

    // Proof media goes out FIRST (Feature 4), so the text reply can
    // refer to it ("proof upar bhej di hai"). Best-effort: a failed
    // media send must never cost the customer their text reply — the
    // model was already told a proof is being sent, and if the send
    // fails the text still goes out (the agent sees the missing media
    // in the thread). Only when a proof was actually found for the
    // service the customer named.
    if (proofService && proofToSend) {
      try {
        await engineSendMedia({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          kind: proofToSend.kind,
          link: proofToSend.mediaUrl,
          caption: proofCaption(proofService),
        })
      } catch (proofErr) {
        console.error(
          '[ai auto-reply] proof media send failed (sending text reply anyway):',
          proofErr,
        )
      }
    }

    // AI voice reply (Feature 3, batch 8): the per-chat mode decides
    // whether this reply goes out as a voice note. Automatic follows
    // the customer's message type (voice in → voice out, text in →
    // text out). The transcription-fallback reply stays text — there
    // is nothing to voice back about a message we could not hear.
    // A real voice note goes out through the existing voice:true
    // media path — never fake audio. On synthesis failure the reply
    // falls back to text, EXCEPT in voice_only mode, where a text
    // fallback is not allowed: the reply stays unsent and the inbound
    // waits in the inbox for a human.
    const voiceMode = await loadChatVoiceMode(db, conversationId)
    const voiceSettings = await loadVoiceSettingsForDispatch(db, accountId)
    const decision = decideVoiceReply({
      mode: voiceMode,
      inboundIsVoice: voiceNote,
      defaultVoice: resolveTtsVoice(voiceSettings),
    })
    let sentAsVoice = false
    if (decision.sendVoice && decision.voiceName && !voiceFallback) {
      const audio = await synthesizeAiVoiceReply({
        db,
        accountId,
        config,
        poolKeys,
        settings: voiceSettings,
        voiceName: decision.voiceName,
        text: replyText,
      })
      if (audio.ok) {
        try {
          await engineSendMedia({
            accountId,
            userId: configOwnerUserId,
            conversationId,
            contactId,
            kind: 'audio',
            link: audio.audioUrl,
            // Meta ignores captions on audio; the text is stored as
            // the message's content_text so the thread + AI context
            // keep the reply's words.
            caption: replyText,
          })
          sentAsVoice = true
        } catch (sendErr) {
          console.error('[ai auto-reply] voice-note send failed:', sendErr)
        }
      } else {
        console.error(
          '[ai auto-reply] voice synthesis failed:',
          audio.code,
          audio.message,
        )
        if (voiceMode === 'voice_only') return
      }
    }
    if (!sentAsVoice) {
      await engineSendText({
        accountId,
        userId: configOwnerUserId,
        conversationId,
        contactId,
        text: replyText,
        aiGenerated: true,
      })
    }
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

const VOICE_SETTINGS_COLUMNS =
  'tts_enabled, tts_provider, voice_clone_status, clone_sample_url, voice'
const VOICE_SETTINGS_COLUMNS_LEGACY =
  'tts_enabled, tts_provider, voice_clone_status, clone_sample_url'

/**
 * Read the account's voice_settings row for the auto-reply voice
 * path (same shape the TTS route reads). Null when the table/row is
 * missing, or when the `voice` column isn't applied yet (migration
 * 079 pending) — the code default voice (Fenrir) applies until then.
 * Never throws: a failed lookup means "TTS not configured", which
 * the synthesis reports honestly as tts_not_configured.
 */
async function loadVoiceSettingsForDispatch(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
): Promise<VoiceSettingsRow | null> {
  try {
    const { data, error } = await db
      .from('voice_settings')
      .select(VOICE_SETTINGS_COLUMNS)
      .eq('account_id', accountId)
      .maybeSingle()
    if (!error) return (data ?? null) as VoiceSettingsRow | null
    if (isMissingColumnError(error)) {
      const legacy = await db
        .from('voice_settings')
        .select(VOICE_SETTINGS_COLUMNS_LEGACY)
        .eq('account_id', accountId)
        .maybeSingle()
      if (legacy.error) return null
      return (legacy.data ?? null) as VoiceSettingsRow | null
    }
    return null
  } catch {
    return null
  }
}

/**
 * Synthesise the auto-reply's voice note (Feature 3, batch 8).
 *
 * TTS is Gemini-native, so only Gemini-capable keys can do it: the
 * account's primary key when it is a Gemini key, then the pool's
 * Gemini keys, in rotation order. The shared
 * `synthesizeVoiceWithFallback` tries each in turn and stops at the
 * first success — a 429/quota failure on one key falls through to
 * the next, exactly like chat generation. Never returns fake audio:
 * every failure is a `{ ok: false, code, message }` the caller
 * handles (text fallback, or no send in voice_only mode).
 */
async function synthesizeAiVoiceReply(args: {
  db: ReturnType<typeof supabaseAdmin>
  accountId: string
  config: AiConfig
  poolKeys: PoolKey[]
  settings: VoiceSettingsRow | null
  voiceName: string
  text: string
}): Promise<TtsSynthesisResult> {
  const { db, accountId, config, poolKeys, settings, voiceName, text } = args
  const isGemini =
    config.provider === 'openai_compatible' &&
    (config.baseUrl ?? '').includes('generativelanguage.googleapis.com')
  const candidates: { apiKey: string; baseUrl: string | null }[] = [
    ...(isGemini
      ? [{ apiKey: config.apiKey, baseUrl: config.baseUrl }]
      : []),
    ...geminiPoolKeys(poolKeys).map((key) => ({
      apiKey: key.apiKey,
      baseUrl: key.baseUrl,
    })),
  ]
  if (candidates.length === 0) {
    return {
      ok: false,
      code: TTS_AI_UNAVAILABLE_CODE,
      message: TTS_AI_UNAVAILABLE_MESSAGE,
    }
  }
  const storage: TtsStorage = {
    async uploadOgg(path, ogg) {
      const { error } = await db.storage
        .from('chat-media')
        .upload(path, ogg, { contentType: 'audio/ogg', upsert: false })
      return { error: error ? new Error(error.message) : null }
    },
    publicUrl(path) {
      return db.storage.from('chat-media').getPublicUrl(path).data.publicUrl
    },
  }
  return synthesizeVoiceWithFallback({
    settings,
    text,
    candidates,
    storage,
    accountId,
    voiceOverride: voiceName,
  })
}
