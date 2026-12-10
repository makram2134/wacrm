import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledge } from './knowledge'
import { runHeadTask } from './hierarchy'
import { loadKeyPool, geminiPoolKeys } from './key-pool'
import {
  loadChatVoiceSettings,
  resolveElevenLabsGenderForMode,
  type VoiceReplyDecision,
} from './voice-mode'
import {
  createElevenLabsClient,
  type ElevenLabsConfig,
} from '@/lib/elevenlabs/client'
import { loadElevenLabsConfig } from '@/lib/elevenlabs/config'
import {
  convertElevenLabsMp3ToVoiceNote,
  synthesizeElevenLabsVoiceAsync,
  waitForElevenLabsTts,
} from '@/lib/elevenlabs/tts'
import {
  listElevenLabsVoices,
  resolveRegistryVoiceId,
  type ElevenLabsVoiceRow,
} from '@/lib/elevenlabs/voices'
import {
  GEMINI_TTS_MODEL,
  GEMINI_TTS_MODEL_FAST,
  resolveElevenLabsEngine,
  resolveTtsProvider,
  synthesizeVoiceWithFallback,
  TTS_AI_UNAVAILABLE_CODE,
  TTS_AI_UNAVAILABLE_MESSAGE,
  TTS_PROVIDER_ERROR_CODE,
  TTS_PROVIDER_TIMEOUT_CODE,
  type TtsStorage,
  type TtsSynthesisResult,
  type VoiceSettingsRow,
} from '@/lib/experience/tts'
import type { AiConfig } from './types'
import type { PoolKey } from './key-pool'
import { isMissingColumnError } from '@/lib/sales/db'
import { buildSystemPrompt } from './defaults'
import {
  buildMemoryAwareHandoffFallback,
  buildMemorySection,
  loadConversationMemory,
  refreshConversationMemory,
} from './conversation-memory'
import { buildHandoffSummary } from './handoff'
import { logAiUsage } from './usage'
import { latestInboundMessage, latestUserMessage } from './query'
import { loadSalesKnowledge, withCombosForMessage } from './sales-knowledge'
import { buildSalesPromptSection } from './sales-prompt'
import { loadCustomerOpenOrders } from '@/lib/orders/tracking'
import { recordWebsiteOrder } from '@/lib/orders/website-order'
import { parseWebsiteOrder } from './website-order'
import {
  buildWebsiteOrderReply,
  formatWebsiteOrderPaymentDetails,
} from './website-order-reply'
import { extractLockedPaymentDetails } from './locked-payment-block'
import {
  buildPaymentDetailsReply,
  guardPaymentPromise,
  isPaymentDetailsRequest,
  replyNeedsPaymentDetails,
} from './payment-details-reply'
import { loadPaymentSettings } from '@/lib/payments/settings'
import { transcribeVoiceNote } from './transcribe'
import { detectCustomerLanguage, type CustomerLanguage } from './language'
import {
  FALLBACK_PRICES,
  buildPriceListPromptSection,
  getStorePrices,
} from '@/lib/store-prices'
import { isSupportConversation } from './support'
import {
  engineSendInteractiveButtons,
  engineSendInteractiveList,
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
import {
  AI_INTERACTIVE_INSTRUCTION,
  canSendInteractive,
  parseInteractiveReply,
} from './interactive-reply'

/**
 * Fallback reply for a pinned-on chat when the model answers with
 * only the [[HANDOFF]] marker (empty text after stripping). The user
 * ordered the bot to keep replying here, so instead of handing off
 * we ask what exactly they need — never inventing an answer (or a
 * price). No website link here: this fallback is a "what do you
 * need?" ask, not a services/price reply, so the link is not
 * relevant — it goes out only when it is (see
 * WEBSITE_LINK_INSTRUCTION below).
 *
 * MEMORY GUARD (2026-12-10): this generic ask is the LAST resort.
 * The dispatcher tries `buildMemoryAwareHandoffFallback(memory,
 * latestInboundText)` first — the actual latest inbound wins over
 * the stored memory (whose "Latest request" can still name the
 * previous message), and when the latest inbound is only a greeting
 * the stored memory records what the customer wants, so the reply
 * references it instead of re-asking "exactly kya chahiye". This
 * constant only goes out when neither holds anything usable, i.e.
 * the need genuinely is not recorded.
 */
export const PINNED_ON_HANDOFF_FALLBACK =
  'Ji, batayein aapko exactly kya chahiye? Apni requirement tafseel se batayein.'

/**
 * Sent when a customer's voice note could not be transcribed (download
 * failed, Gemini error, empty transcript). English, per the owner's
 * rule that voice notes are always answered in English. Asks the
 * customer to type the message instead — the bot is NOT pausing here.
 */
export const VOICE_TRANSCRIPTION_FALLBACK =
  "Sorry, I couldn't hear your voice note. Could you please type your message here?"

/**
 * Store website — the single canonical URL the AI may share. Used
 * both by the system-prompt instruction below and by the voice-reply
 * link follow-up at the end of dispatch, so the link can never drift
 * between the two.
 */
export const STORE_WEBSITE_URL = 'https://ah-vision-store.vercel.app/'

/**
 * Website link, spoken AND texted (Part 6) — appended to the system
 * prompt for auto_reply mode, right after the proof instruction.
 *
 * RELEVANCE GATE (2026-12-09, user order — the link was going out
 * on every reply): share the website link ONLY when it is genuinely
 * useful for this customer in this reply — when they asked for the
 * website or the link, or when they want to browse the full
 * services/prices list or place an order themselves on the site.
 * NEVER add the link as a default sign-off, and never attach it to
 * confirmations, payment details, short answers, order updates, or
 * follow-ups. A reply about a service is not by itself a reason to
 * include the link.
 *
 * When the link IS relevant, the AI must SAY it in the reply itself
 * ("aap hamari website ko visit bhi kar sakte hain") AND put the link
 * in the text below, with a line like "maine aapko neeche website ki
 * link bhi share kar di hai, aap isme detail bhi le sakte hain" —
 * never a bare link, and never a bare "kya chahiye" after a link.
 * The text part matters most for voice replies: Meta ignores captions
 * on audio, so the spoken reply alone would leave the customer with
 * no link — the dispatcher sends the link as its own text message
 * right after a voice reply that mentions the website (see the end
 * of dispatch).
 */
export const WEBSITE_LINK_INSTRUCTION =
  'Share the website link ONLY when it is genuinely useful for this customer in this reply — when they asked for the website or the link, or when they want to browse the full services/prices list or place an order themselves on the site. ' +
  'Never add the link as a default sign-off, and never attach it to confirmations, payment details, short answers, order updates, or follow-ups. ' +
  'When the link IS relevant, say it in the reply itself — for example "aap hamari website ko visit bhi kar sakte hain" — ' +
  'and always include the website link as text below, with a line like "maine aapko neeche website ki link bhi share kar di hai, aap isme detail bhi le sakte hain", ' +
  `followed by the link: ${STORE_WEBSITE_URL} — never send a bare link on its own, and never follow a link with a bare "kya chahiye". ` +
  'The link must appear as text in the reply even when the reply goes out as a voice note.'

/** Does the reply text mention the store website URL? */
export function replyMentionsWebsite(replyText: string): boolean {
  return replyText.includes(STORE_WEBSITE_URL.replace(/\/$/, ''))
}

/**
 * The short text message sent right after a voice reply that mentions
 * the website (Meta ignores captions on audio, so the link needs its
 * own message). In the reply's language — the same detected language
 * the system prompt was built with.
 */
export function websiteLinkFollowUpText(language: CustomerLanguage): string {
  switch (language) {
    case 'hinglish':
      return (
        'maine aapko neeche website ki link bhi share kar di hai, aap isme detail bhi le sakte hain\n' +
        STORE_WEBSITE_URL
      )
    case 'urdu':
      return (
        'میں نے آپ کو نیچے ویب سائٹ کا لنک بھی شیئر کر دیا ہے، آپ اس میں تفصیل بھی دیکھ سکتے ہیں\n' +
        STORE_WEBSITE_URL
      )
    case 'english':
    default:
      return (
        "I've also shared our website link below — you can check the details there\n" +
        STORE_WEBSITE_URL
      )
  }
}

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
  /**
   * Forced welcome "Baat Krein" voice greeting (2026-12-09): plain
   * data, NOT a model instruction. When set, the dispatcher skips
   * the model call entirely, sends `text` as the reply, and forces
   * it out as a voice note in `voiceName` — bypassing the
   * short→text `automatic` outcome. `voiceName` may be omitted
   * (unknown gender): the account default voice applies. The
   * per-chat voice mode is never changed; the forced voice is
   * written to the conversation's voice lock instead, so future
   * voice replies keep the greeting's gender. On synthesis failure
   * the SAME text goes out as a text message (never silence).
   * The forced path runs through every eligibility gate below —
   * it bypasses only the model call and the voice decision.
   */
  forcedVoiceGreeting?: { text: string; voiceName?: string }
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * One exception: the Welcome "Baat Krein" tap (see
 * `forcedVoiceGreeting` on the args) — the flow DOES consume that tap
 * and its `end` node sends nothing, so the webhook dispatches here
 * with a forced greeting instead. The forced path still runs through
 * every eligibility gate below; only the model call and the voice
 * decision are bypassed.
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
    forcedVoiceGreeting,
  } = args

  try {
    const db = supabaseAdmin()
    // Dispatch clock (Worker B speed audit): the ElevenLabs wait
    // budget below is computed from the time already spent in this
    // dispatch, so a slow model call leaves a shorter TTS wait and
    // the reply (voice or text fallback) still fits inside the
    // webhook route's 60 s maxDuration.
    const dispatchStartedAtMs = Date.now()

    // Eligibility gates, loaded in ONE parallel batch (Worker B
    // speed audit, 2026-12-09): all five legs are independent
    // reads — config, conversation row, support lookup, per-chat
    // override, active auto-responders — and awaiting them one
    // after another was five serial DB round trips before any
    // reply work started. The checks below run in the same order,
    // on the same values, so the gates behave exactly as before.
    // (One cost: when AI is off, the other four reads still run —
    // read-only, and the hot path is the AI-on dispatch.)
    const [config, convResult, supportMode, aiOverride, autoRespondersResult] =
      await Promise.all([
        loadAiConfig(db, accountId),
        db
          .from('conversations')
          .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
          .eq('id', conversationId)
          .maybeSingle(),
        isSupportConversation(db, accountId, contactId),
        isAiOverrideEnabled(db, conversationId),
        db
          .from('automations')
          .select('id')
          .eq('account_id', accountId)
          .eq('is_active', true)
          .in('trigger_type', ['new_message_received', 'keyword_match'])
          .limit(1),
      ])
    if (!config || !config.autoReplyEnabled) return

    const { data: conv, error: convErr } = convResult
    if (convErr || !conv) return

    // Support mode: a contact tagged "Support" is in an AI support chat
    // (started by tapping Support in the welcome menu). The bot is the
    // designated responder there, so the two gates that normally keep
    // it quiet do not apply — the account-wide stand-down below, and
    // the assignment gate (the Inbound Tag & Route automation assigns
    // every thread to a human). Fail-open: a failed lookup means "not
    // support", i.e. today's behaviour. A human can still take over
    // mid-chat via `ai_autoreply_disabled`.
    // Per-chat toggle: the user pinned AI ON for this conversation
    // (inbox header switch / Resume AI). Lifts the same two gates as
    // support mode. Fail-open like the support lookup above.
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
    const { data: autoResponders } = autoRespondersResult
    if (!gateLifted && autoResponders && autoResponders.length > 0) return

    if (conv.assigned_agent_id && !gateLifted) return // a human owns this thread
    if (conv.ai_autoreply_disabled) return // handed off / turned off here

    // 24h conversation memory (Part 1): loaded in parallel with the
    // recent-turn context, by conversation_id only — never another
    // conversation's data. Fail-open (null): a missing table or a
    // failed lookup means "no memory", i.e. today's behaviour.
    // The latest inbound rides in the same batch (Worker B speed
    // audit): it only needs conversation_id / inboundMessageId,
    // and awaiting it AFTER the batch was one more serial round
    // trip before the voice-note check below.
    const [messages, memory, latestInbound] = await Promise.all([
      buildConversationContext(db, conversationId),
      loadConversationMemory(db, conversationId),
      latestInboundMessage(db, conversationId, inboundMessageId),
    ])

    // A voice note carries no text, so the context builder excluded it
    // — without this the bot would reply to stale text, or stay silent
    // when a voice note is the customer's first message. If the inbound
    // is a voice note, transcribe it with Gemini and treat the
    // transcript as the latest user turn. Only Gemini accounts can
    // transcribe (the native Gemini API); on any other provider the
    // voice note takes the fixed "couldn't hear it, please type"
    // fallback below — the model must NEVER answer the stale text
    // context instead, which is what produced the repeated
    // "kya chahiye" after a voice note that already stated the order.
    // The transcription itself runs after the rate-limit check below,
    // so a throttled account never burns the shared key on it.
    const isGemini =
      config.provider === 'openai_compatible' &&
      (config.baseUrl ?? '').includes('generativelanguage.googleapis.com')
    // The latest inbound, already loaded in the batch above: only
    // it tells us the message we're answering is a voice note
    // (audio + media, no text). A row that already carries text is
    // a persisted transcript from an earlier dispatch (see
    // `persistVoiceTranscript`) — the transcript is already in
    // `messages` via the context builder, so there is nothing to
    // transcribe again.
    let pendingVoice: {
      messageId: string | null
      mediaUrl: string
      mediaType: string | null
    } | null = null
    // Transcript of the pending voice note, when transcription
    // succeeds: the audio row carries no text, so without this the
    // handoff fallback below would quote a stale stored request
    // instead of what the customer just said — the same
    // stale-context class as the 2026-12-10 text case.
    let transcribedVoiceText: string | null = null
    // Set when the latest inbound IS a voice note but this account
    // cannot transcribe it (non-Gemini provider): there is no
    // transcript to answer from.
    let voiceNotTranscribable = false
    if (
      latestInbound?.content_type === 'audio' &&
      latestInbound.media_url &&
      !latestInbound.content_text?.trim()
    ) {
      if (isGemini) {
        pendingVoice = {
          messageId: latestInbound.id ?? null,
          mediaUrl: latestInbound.media_url,
          mediaType: latestInbound.media_type,
        }
      } else {
        voiceNotTranscribable = true
      }
    }
    if (messages.length === 0 && !pendingVoice && !voiceNotTranscribable) return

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
    // Started here — not awaited — so it runs concurrently with the
    // transcription below; awaited right after, so the indicator is
    // still out before the model call and a slow Meta call only
    // delays us by whatever transcription didn't already cover.
    const typingPromise = inboundMessageId
      ? showTypingIndicator(db, accountId, inboundMessageId)
      : Promise.resolve()

    // Transcribe the pending voice note now that we're committed.
    // Success → the transcript becomes the latest user turn, AND is
    // persisted back onto the audio message row (best-effort, see
    // `persistVoiceTranscript`) so the NEXT turn's context still
    // contains it — without the persist the voice turn vanishes from
    // later turns (the context builder only reads text rows) and the
    // bot re-asks "kya chahiye" for an order already stated. The
    // reply follows the customer's own language (Feature 3, batch 8:
    // Hindi → Hindi, English → English, Hinglish → Hinglish) — this
    // SUPERSEDES the old standing rule that voice-note replies stay
    // English. Failure → send the fixed "couldn't hear it, please
    // type" reply instead of calling the model on nothing. A voice
    // note this account cannot transcribe at all (non-Gemini
    // provider) takes the same fallback path.
    let voiceFallback = voiceNotTranscribable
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
        transcribedVoiceText = transcript
        // Fire-and-forget: the reply doesn't depend on it, and the
        // retrieval + model call below give it seconds to land. A
        // failed persist only loses the next turn's memory of this
        // voice note — never this reply.
        if (pendingVoice.messageId) {
          void persistVoiceTranscript(db, pendingVoice.messageId, transcript)
        }
      } catch (err) {
        console.error('[ai auto-reply] voice transcription failed:', err)
        voiceFallback = true
      }
    }
    await typingPromise
    if (messages.length === 0 && !voiceFallback) return

    // Ground the reply — knowledge, verified prices, sales guidance,
    // open orders, and the key pool — in ONE parallel batch (Part 2).
    // Every leg depends only on the messages + latest user turn (the
    // voice transcript included), never on each other, so running them
    // one after another was pure latency: five round trips back to
    // back before the model call. Every leg stays fail-open with its
    // old fallback (a failed leg yields that fallback, never a lost
    // reply); knowledge additionally catches now, because one
    // rejection would fail the whole `Promise.all` — the old
    // sequential code let a knowledge throw kill the dispatch, which
    // contradicts its "best-effort" comment.
    //   - knowledge: best-effort excerpts for this question.
    //   - priceEntries: verified store prices only — the model must
    //     never invent a price (it once quoted TikTok Likes 1K at PKR
    //     120; the real price is Rs 950). The same list drives the
    //     combo suggestions below.
    //   - salesRaw: discounts, bundles, objections, FAQs, combos
    //     from the account's own sales data. Combos are derived for
    //     the service the customer is asking about.
    //   - customerOrders: the contact's open orders, so the model
    //     answers order-status questions from verified data instead
    //     of inventing an order.
    //   - poolKeys: loaded once for this dispatch — the head run
    //     below and the voice synthesis after it share it.
    // The voice-mode + voice-settings loads start here too and are
    // awaited only in the voice-decision block below, so they run
    // concurrently with the model call instead of sequentially after
    // it. Both loaders are fail-open and never reject, so floating
    // them across the early returns below is safe.
    const latestUserTurn = latestUserMessage(messages)
    // Mode + locked voice in ONE query (`loadChatVoiceSettings`,
    // Worker B speed audit): the old code floated the mode load,
    // then `resolveVoiceForReply` loaded the lock in a SECOND query
    // to the same table after the model call. The lock is passed
    // through to the resolver below instead of re-loaded.
    const chatVoiceSettingsPromise = loadChatVoiceSettings(db, conversationId)
    const voiceSettingsPromise = loadVoiceSettingsForDispatch(db, accountId)
    // ElevenLabs (primary voice provider when configured): the key
    // + registry voices load in parallel with the batch below — the
    // registry is only read when a key exists, and a failed load
    // reads as "not configured" (Gemini path), never a lost reply.
    // Awaited only in the voice-decision block, so it runs
    // concurrently with the model call instead of serially after it.
    const elevenLabsPromise = loadElevenLabsConfig(db, accountId)
      .then(async (config) => ({
        config,
        voices: config
          ? await listElevenLabsVoices(db, accountId).catch(
              () => [] as ElevenLabsVoiceRow[],
            )
          : ([] as ElevenLabsVoiceRow[]),
      }))
      .catch(() => ({
        config: null as ElevenLabsConfig | null,
        voices: [] as ElevenLabsVoiceRow[],
      }))
    // Forced welcome greeting: no grounding, no prices, no sales
    // knowledge, no open orders — the greeting text is supplied by
    // the caller and the model is never consulted. Only the key pool
    // still loads: the voice synthesis below shares it. (The
    // voice-mode / voice-settings / ElevenLabs loads above still
    // run — the voice block needs them.)
    const [knowledge, priceEntries, salesRaw, customerOrders, poolKeys] =
      await Promise.all([
        forcedVoiceGreeting || voiceFallback
          ? Promise.resolve([] as string[])
          : retrieveKnowledge(
              db,
              accountId,
              config,
              latestUserTurn,
            ).catch(() => [] as string[]),
        forcedVoiceGreeting
          ? Promise.resolve(FALLBACK_PRICES)
          : getStorePrices().catch(() => FALLBACK_PRICES),
        forcedVoiceGreeting
          ? Promise.resolve({
              settings: null,
              bundles: [],
              objections: [],
              faqs: [],
              combos: [],
            })
          : loadSalesKnowledge(db, accountId).catch(() => ({
              settings: null,
              bundles: [],
              objections: [],
              faqs: [],
              combos: [],
            })),
        forcedVoiceGreeting
          ? Promise.resolve(
              [] as Awaited<ReturnType<typeof loadCustomerOpenOrders>>,
            )
          : loadCustomerOpenOrders(db, accountId, contactId).catch(() => []),
        loadKeyPool(db, accountId).catch(() => []),
      ])
    const salesKnowledge = withCombosForMessage(
      salesRaw,
      priceEntries,
      latestUserTurn,
    )

    // Website-order hook (WEBSITE ORDER AI CATCH AND REPLY) — runs
    // BEFORE the generic model reply, inside this dispatcher, reusing
    // the existing dispatch path below (gates, hasNewerInbound, bump,
    // engineSendText). No second dispatcher, no direct Meta send.
    //
    // Placement: after the eligibility gates above (AI OFF / Take
    // over / human-assigned → no bot order reply, exactly like the
    // generic reply) and after the grounding batch, so `priceEntries`
    // is already loaded for the record's service_category — but
    // BEFORE the proof detection, the system prompt, and the model
    // call, which a website order never needs. A parsed order takes
    // the deterministic confirmation below instead of the model
    // reply or the pinned-on handoff fallback — "exactly kya
    // chahiye?" never fires for a website order. A parse failure
    // (malformed order text) returns null and falls through to the
    // normal AI reply — never silence, never raw JSON, never a crash.
    //
    // First-message case: the route invokes this dispatcher for a
    // first inbound when the contact was auto-pinned
    // (`isFirstInboundMessage && aiAutoPinned`, even though the
    // Welcome Flow consumed the message), and the Welcome Flow's own
    // sends run before the AI dispatch in `runInboundDispatch` — so
    // the welcome voice + poster land first and this order reply
    // follows them; it is never swallowed by the flow.
    //
    // Order of operations: record FIRST, then reply — a send failure
    // still leaves the order. A record failure is logged and the
    // reply still goes out; it must never silence the customer.
    // `inboundMessageId` is the Meta wamid (`messages.message_id`,
    // the value Meta repeats on retry) — that is what
    // `recordWebsiteOrder` dedupes on, so a duplicate delivery
    // creates one order and, via the route's duplicate-retry gate +
    // the hasNewerInbound / bump guards below, sends one reply.
    //
    // 24h window: none needed here beyond the generic path — this
    // dispatch only runs on a message that just landed, so the
    // session window is open and the reply goes out as free-form
    // text through `engineSendText`, exactly like the generic reply.
    let websiteOrderReply: string | null = null
    if (!voiceFallback && !forcedVoiceGreeting) {
      const websiteOrder = parseWebsiteOrder(latestUserMessage(messages))
      if (websiteOrder) {
        if (inboundMessageId) {
          try {
            await recordWebsiteOrder(
              db,
              {
                accountId,
                userId: configOwnerUserId,
                contactId,
                conversationId,
                inboundMessageId,
                order: websiteOrder,
              },
              { priceEntries },
            )
          } catch (err) {
            console.error(
              '[ai auto-reply] website order record failed (replying anyway):',
              err,
            )
          }
        } else {
          // No wamid to dedupe on — reply without recording rather
          // than inventing an id or dropping the customer's order.
          console.warn(
            '[ai auto-reply] website order without inbound wamid — replying without recording',
            { conversationId },
          )
        }
        const paymentSettings = await loadPaymentSettings(db, accountId)
        const lockedPaymentDetails = extractLockedPaymentDetails(
          config.systemPrompt,
        )
        websiteOrderReply = buildWebsiteOrderReply(
          websiteOrder,
          paymentSettings,
          lockedPaymentDetails,
        )
      }
    }

    // Payment-details hook (PART 2) — the customer asked for the payment
    // details / account number. Deterministic reply, no model call: the
    // model promises details it never sends (2026-12-10 live case,
    // "king.s bowy"). Runs only when no website-order reply was built.
    let paymentDetailsReply: string | null = null
    if (!voiceFallback && !forcedVoiceGreeting && !websiteOrderReply) {
      if (isPaymentDetailsRequest(latestUserMessage(messages))) {
        const lockedDetails = extractLockedPaymentDetails(config.systemPrompt)
        const paymentSettings = await loadPaymentSettings(db, accountId)
        const details =
          lockedDetails ?? formatWebsiteOrderPaymentDetails(paymentSettings)
        paymentDetailsReply = buildPaymentDetailsReply(details)
      }
    }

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
    if (
      !voiceFallback &&
      !forcedVoiceGreeting &&
      !websiteOrderReply &&
      !paymentDetailsReply &&
      isProofRequest(latestUserMessage(messages))
    ) {
      proofService = matchProofService(
        latestUserMessage(messages),
        priceEntries,
      )
      if (proofService) {
        proofToSend = await findServiceProof(db, accountId, proofService)
      }
    }

    // No system prompt on the forced path — there is no model call
    // to feed it to. The greeting text is supplied by the caller.
    // Same for a website order: its reply is deterministic, so no
    // prompt is built and no model call runs for it.
    let systemPrompt = ''
    if (!forcedVoiceGreeting && !websiteOrderReply && !paymentDetailsReply) {
      systemPrompt = buildSystemPrompt({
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
      // 24h memory + past deals (Parts 1 + 5): the model sees what
      // this customer already told us, so it confirms stored
      // details instead of re-asking "kya chahiye".
      memorySection: buildMemorySection(memory),
    })
    if (proofService) {
      systemPrompt +=
        '\n\n' + proofInstructionForSystemPrompt({
          service: proofService,
          proof: proofToSend,
        })
    }
    // Website link, spoken AND texted (Part 6) — see
    // WEBSITE_LINK_INSTRUCTION above.
    systemPrompt += '\n\n' + WEBSITE_LINK_INSTRUCTION
    // Interactive replies (buttons / list) — the model may append
    // ONE ```interactive block when a tap would help close the deal
    // fast. See `./interactive-reply`: allowlisted intents/ids only,
    // validated on parse, plain-text fallback on anything invalid.
    systemPrompt += '\n\n' + AI_INTERACTIVE_INSTRUCTION
    }

    // (The key pool was loaded in the parallel batch above and is
    // shared by the head run below and the voice synthesis after it.)

    // Voice-note fallback: nothing to answer from, so skip the model
    // and send the fixed reply. The handoff path below is bypassed —
    // the bot is NOT pausing, it is asking for the message in text.
    let replyText: string
    if (voiceFallback) {
      replyText = VOICE_TRANSCRIPTION_FALLBACK
    } else if (forcedVoiceGreeting) {
      // Forced welcome "Baat Krein" greeting: the caller supplies the
      // exact text — no model call, no handoff, no proof. The voice
      // block below forces this out as a voice note in the
      // caller-supplied voice.
      replyText = forcedVoiceGreeting.text
    } else if (websiteOrderReply) {
      // Website order: the deterministic confirmation built above —
      // no model call, no handoff, no proof, no interactive block.
      // TEXT ONLY by the AI text-only policy (the send path below
      // never voices an AI reply). It still flows through the
      // hasNewerInbound check, the bump guard, and engineSendText
      // below, exactly like a model reply.
      replyText = websiteOrderReply
    } else if (paymentDetailsReply) {
      // Payment-details request: the deterministic reply built above —
      // no model call, no handoff, no proof, no interactive block.
      // TEXT ONLY, flows through hasNewerInbound / bump / engineSendText
      // exactly like the website-order reply.
      replyText = paymentDetailsReply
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
          // Memory guard: the 24h memory was loaded before the model
          // call — when it already records what this customer wants,
          // reference it instead of sending the generic "exactly kya
          // chahiye?" ask below. Only when the memory holds nothing
          // usable does the generic fallback go out.
          // STALE-CONTEXT FIX (2026-12-10): the memory's "Latest
          // request" can still name the PREVIOUS message — the
          // refresh lands after the reply — so the actual latest
          // inbound text goes in first and wins over the stored
          // request whenever it is a real question/request (a voice
          // note's fresh transcript counts too: its row has no
          // text). The stored-memory path applies only when the
          // latest inbound is a bare greeting or empty.
          replyText =
            text ||
            buildMemoryAwareHandoffFallback(
              memory,
              latestInbound?.content_text?.trim() ||
                transcribedVoiceText,
            ) ||
            PINNED_ON_HANDOFF_FALLBACK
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

      // Payment-promise guard (PART 2) — model path only: if the model
      // promised payment details without sending an account number, attach
      // the real details (or strip the promise when none are configured)
      // so the promise is never left broken. Details resolve ONLY when the
      // guard would act, so no extra DB read lands on ordinary replies.
      if (replyNeedsPaymentDetails(replyText)) {
        const lockedDetails = extractLockedPaymentDetails(config.systemPrompt)
        const paymentSettings = await loadPaymentSettings(db, accountId)
        replyText = guardPaymentPromise(
          replyText,
          lockedDetails ?? formatWebsiteOrderPaymentDetails(paymentSettings),
        )
      }
    }

    if (
      inboundMessageId &&
      (await hasNewerInbound(db, conversationId, inboundMessageId))
    ) {
      // A newer inbound arrived while the reply was being generated —
      // the newer run owns the reply. Logged, never silent: without
      // this line a burst of customer messages looks exactly like
      // "the bot stopped replying" (2026-12-09 outage: this fired
      // for the 12:33:24 "btao yar" run, whose model call finished
      // after the 12:33:37 message had already landed).
      console.warn(
        '[ai auto-reply] skipping send — a newer inbound arrived while the reply was being generated; leaving it to the newer run.',
        { conversationId, inboundMessageId },
      )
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
      // The guard refused the send (bot paused or thread taken over
      // between the eligibility check and the send). Logged, never
      // silent: without this line a refused bump looks exactly like
      // "the bot stopped replying" after a successful model call.
      console.warn(
        '[ai auto-reply] bump_ai_reply_count refused the send (bot paused or thread taken over between check and send); reply not sent.',
        { conversationId },
      )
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

    // AI auto-replies are TEXT ONLY (user decision 2026-12-09):
    // voice generation is too slow under load — when 10–15 people
    // message at once, replies go late and customers are lost. The
    // AI NEVER sends a voice note: not for long/explanatory replies,
    // not even when a customer explicitly asks for voice
    // ("Voice karo"). Voice is owner-manual only — the owner clicks
    // the voice button in the composer, types, and the voice note is
    // generated and sent (POST /api/experience/tts, untouched by
    // this change). This supersedes the short→text / long→voice
    // rule (`decideVoiceReply` / `resolveVoiceForReply`) for AI
    // replies, and the forced welcome greeting goes out as TEXT too
    // (its text is already the reply) with no voice lock written.
    // The voice decision below is the single gate: with sendVoice
    // false the synthesis block never runs, so no TTS call is ever
    // made for an AI reply. The per-chat voice mode now only drives
    // the owner's manual composer sends. The voice machinery below
    // (loads, synthesis block, `synthesizeAiVoiceReply`) is retained,
    // not deleted, so the policy can be re-enabled by restoring the
    // decision — it is unreachable while sendVoice stays false.
    // (The loads still run — they parallel the model call and cost
    // ~nothing wall-clock; the values are only referenced by the
    // unreachable synthesis block.)
    const chatVoiceSettings = await chatVoiceSettingsPromise
    const voiceMode = chatVoiceSettings.mode
    const voiceSettings = await voiceSettingsPromise
    const elevenLabs = await elevenLabsPromise
    const decision: VoiceReplyDecision = { sendVoice: false, voiceName: null }
    let sentAsVoice = false
    if (decision.sendVoice && decision.voiceName && !voiceFallback) {
      // A THROWING synthesis falls back to text exactly like an
      // `{ ok: false }` synthesis does. Before this catch, a throw
      // (e.g. the chat-media storage upload's fetch throwing —
      // `resolveTtsSynthesis` wraps its Gemini fetch but NOT
      // `storage.uploadOgg`, and neither
      // `synthesizeVoiceWithFallback` nor this dispatcher caught it)
      // escaped to the outer catch and the reply vanished after a
      // successful model call — the 2026-12-09 outage, where voice
      // replies stopped while the chat's mode was female and resumed
      // the moment the mode went text_only. Only voice_only keeps
      // the reply unsent.
      let audio: TtsSynthesisResult | null = null
      try {
        audio = await synthesizeAiVoiceReply({
          db,
          accountId,
          config,
          poolKeys,
          settings: voiceSettings,
          voiceName: decision.voiceName,
          text: replyText,
          elevenLabsConfig: elevenLabs.config,
          elevenLabsVoices: elevenLabs.voices,
          dispatchStartedAtMs,
        })
      } catch (synthErr) {
        console.error(
          '[ai auto-reply] voice synthesis threw (falling back to text):',
          synthErr,
        )
        // EXCEPT on the forced welcome path: the tap gets no reply
        // at all today, so the greeting TEXT is the fallback — a
        // voice_only mode must not turn the greeting into silence.
        if (voiceMode === 'voice_only' && !forcedVoiceGreeting) return
      }
      if (audio?.ok) {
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
      } else if (audio) {
        console.error(
          '[ai auto-reply] voice synthesis failed:',
          audio.code,
          audio.message,
        )
        // Same forced-path exception as the throw above: the greeting
        // text goes out instead of silence.
        if (voiceMode === 'voice_only' && !forcedVoiceGreeting) return
      }
    }
    if (!sentAsVoice) {
      // Interactive reply (buttons / list) — parsed from the model's
      // reply AFTER it is final (handoff/fallback logic above and
      // the hasNewerInbound check have already run). The forced
      // welcome greeting supplies exact text and never produces an
      // interactive; the voice-transcription fallback is fixed text
      // too. An interactive goes out only inside Meta's 24h window
      // (measured from the latest inbound); outside it, or when the
      // block is missing/invalid, the stripped text goes out exactly
      // as before. A failed interactive send falls back to that same
      // text — the customer always gets a reply, never silence and
      // never raw JSON. The interactive body carries the question,
      // so the stripped outside text is not sent alongside it.
      const parsed =
        forcedVoiceGreeting || voiceFallback
          ? null
          : parseInteractiveReply(replyText)
      const interactive =
        parsed?.interactive &&
        canSendInteractive(latestInbound?.created_at)
          ? parsed.interactive
          : null
      const textToSend = parsed ? parsed.text : replyText
      if (interactive) {
        try {
          if (interactive.kind === 'list') {
            await engineSendInteractiveList({
              accountId,
              userId: configOwnerUserId,
              conversationId,
              contactId,
              bodyText: interactive.body,
              buttonLabel: interactive.button_label,
              sections: interactive.sections,
              ...(interactive.header
                ? { headerText: interactive.header }
                : {}),
              ...(interactive.footer
                ? { footerText: interactive.footer }
                : {}),
            })
          } else {
            await engineSendInteractiveButtons({
              accountId,
              userId: configOwnerUserId,
              conversationId,
              contactId,
              bodyText: interactive.body,
              buttons: interactive.buttons,
              ...(interactive.header
                ? { headerText: interactive.header }
                : {}),
              ...(interactive.footer
                ? { footerText: interactive.footer }
                : {}),
            })
          }
        } catch (interactiveErr) {
          console.error(
            '[ai auto-reply] interactive send failed (falling back to text):',
            interactiveErr,
          )
          if (textToSend.trim() !== '') {
            await engineSendText({
              accountId,
              userId: configOwnerUserId,
              conversationId,
              contactId,
              text: textToSend,
              aiGenerated: true,
            })
          }
        }
      } else if (textToSend.trim() !== '') {
        await engineSendText({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          text: textToSend,
          aiGenerated: true,
        })
      } else {
        // The model sent only an invalid interactive block and its
        // body was unusable — nothing clean to send. Log it loudly
        // instead of sending raw JSON (or an empty message) to the
        // customer; the inbound still sits in the inbox for a human.
        console.warn(
          '[ai auto-reply] reply was only an invalid interactive block — nothing sent.',
          { conversationId },
        )
      }
    }
    // Website link under a voice reply (Part 6): Meta ignores captions
    // on audio, so when the spoken reply mentions the website URL the
    // customer would otherwise never see the link. Send it as its own
    // short text message right after the voice note, in the reply's
    // language. A text reply already carries the link inline, so
    // nothing extra goes out there; a reply with no website URL sends
    // nothing extra either. Best-effort: the voice reply already went
    // out, so a failed follow-up is logged and never fails the reply.
    if (sentAsVoice && replyMentionsWebsite(replyText)) {
      try {
        await engineSendText({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          text: websiteLinkFollowUpText(
            detectCustomerLanguage(latestUserMessage(messages)),
          ),
          aiGenerated: true,
        })
      } catch (followUpErr) {
        console.error(
          '[ai auto-reply] website-link follow-up failed (voice reply already sent):',
          followUpErr,
        )
      }
    }

    // Refresh the 24h conversation memory from this reply's turns +
    // the contact's current orders (rule-based, no extra LLM call;
    // a newly delivered order shows up in the next refresh).
    // Fire-and-forget so it never blocks or delays the customer
    // send: `refreshConversationMemory` swallows its own errors.
    void refreshConversationMemory(db, {
      accountId,
      conversationId,
      contactId,
      messages,
      openOrders: customerOrders,
      priceEntries,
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

/**
 * Persist a voice note's transcript back onto its `messages` row
 * (Part 2, Gap B fix).
 *
 * The context builder only reads text rows, so a transcript kept
 * only in memory vanishes from every LATER turn: the voice order
 * and the bot's own confirmation of it both drop out of context,
 * and the bot re-asks "kya chahiye" for an order already stated.
 * Writing `[Voice message] <transcript>` into the audio row's
 * `content_text` makes the next turn's context include the voice
 * turn (see `buildConversationContext`), and makes a re-dispatch of
 * the same message a no-op for transcription (the row already
 * carries text, so `pendingVoice` stays null and the stored
 * transcript is used instead of re-transcribing).
 *
 * UI-safe: the inbox audio bubble (`MessageBubble`, `audio` case)
 * renders only the player and never `content_text`, unlike image /
 * video bubbles which show it as a caption.
 *
 * Best-effort and fail-open: returns false on any error — a failed
 * persist only loses the next turn's memory of this voice note,
 * never this reply. Never throws.
 */
async function persistVoiceTranscript(
  db: ReturnType<typeof supabaseAdmin>,
  messageId: string,
  transcript: string,
): Promise<boolean> {
  try {
    const { error } = await db
      .from('messages')
      .update({ content_text: `[Voice message] ${transcript}` })
      .eq('id', messageId)
    if (error) {
      console.warn(
        '[ai auto-reply] voice transcript persist failed (continuing):',
        error,
      )
      return false
    }
    return true
  } catch (err) {
    console.warn(
      '[ai auto-reply] voice transcript persist failed (continuing):',
      err,
    )
    return false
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
 * Budget for the AI voice path's ElevenLabs wait (Worker B speed
 * audit, 2026-12-09).
 *
 * The webhook route runs this whole dispatch inside `after()` under
 * a 60 s `maxDuration`, and the SYNC ElevenLabs POST aborts at its
 * own 30 s timeout (`ELEVENLABS_DEFAULT_TIMEOUT_MS`) — so a cold
 * first generation past 30 s lost the voice note to the text
 * fallback even when the route still had budget left. The async
 * path (queue + poll) has no 30 s generation ceiling, but the wait
 * still has to fit inside the route budget with room left to
 * convert the MP3 and send the reply (or fall back to text):
 *   wait = 60 s route − 10 s pre-dispatch allowance (webhook work
 *   before dispatch: persist, push ≤ 8 s, flows, automations)
 *          − elapsed dispatch time − 6 s convert + send reserve,
 *   clamped to [0, 40 s]. A zero budget skips synthesis outright
 *   and returns the timeout failure, so the dispatcher still sends
 *   the text reply instead of the function being killed mid-wait
 *   with no reply at all.
 */
export const AI_VOICE_ROUTE_BUDGET_MS = 60_000
export const AI_VOICE_PRE_DISPATCH_ALLOWANCE_MS = 10_000
export const AI_VOICE_SEND_RESERVE_MS = 6_000
export const AI_VOICE_WAIT_MAX_MS = 40_000

/**
 * Synthesise the auto-reply's voice note (Feature 3, batch 8).
 *
 * ElevenLabs is the PRIMARY provider when it is configured
 * (`resolveTtsProvider`): the resolved Gemini voice name maps to a
 * registry gender (Aoede → female, Fenrir → male) and the registry
 * voice_id synthesises via the ASYNC ElevenLabs path — queue with
 * `synthesizeElevenLabsVoiceAsync`, poll with
 * `waitForElevenLabsTts`, convert with
 * `convertElevenLabsMp3ToVoiceNote` — with the result returned
 * unchanged. The async path replaces the old sync
 * `synthesizeElevenLabsVoice` call (Worker B speed audit): a sync
 * POST holds the connection until the audio is ready and aborts at
 * 30 s, so a cold first generation past 30 s lost the voice note
 * to the text fallback; the queued job keeps generating
 * server-side and the poll waits for it inside the remaining
 * webhook route budget (see the constants above). Otherwise the
 * Gemini path below runs exactly as before.
 *
 * TTS is Gemini-native, so only Gemini-capable keys can do it: the
 * account's primary key when it is a Gemini key, then the pool's
 * Gemini keys, in rotation order. The shared
 * `synthesizeVoiceWithFallback` tries each in turn and stops at the
 * first success — a 429/quota failure on one key falls through to
 * the next, exactly like chat generation. Never returns fake audio:
 * every failure is a `{ ok: false, code, message }` the caller
 * handles (text fallback, or no send in voice_only mode). An
 * ElevenLabs THROW escapes to the dispatcher's try/catch exactly
 * like a Gemini throw does (the 2026-12-09 outage contract) — it
 * is NOT caught here.
 */
async function synthesizeAiVoiceReply(args: {
  db: ReturnType<typeof supabaseAdmin>
  accountId: string
  config: AiConfig
  poolKeys: PoolKey[]
  settings: VoiceSettingsRow | null
  voiceName: string
  text: string
  /** Null when no ElevenLabs key is configured (env or settings). */
  elevenLabsConfig?: ElevenLabsConfig | null
  /** Registry rows for the account (empty when unconfigured). */
  elevenLabsVoices?: ElevenLabsVoiceRow[]
  /** `Date.now()` at dispatch entry — drives the TTS wait budget. */
  dispatchStartedAtMs?: number
}): Promise<TtsSynthesisResult> {
  const { db, accountId, config, poolKeys, settings, voiceName, text } = args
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
  const elevenLabsVoiceId = args.elevenLabsConfig
    ? resolveRegistryVoiceId(
        args.elevenLabsVoices ?? [],
        resolveElevenLabsGenderForMode({ voiceName }),
      )
    : null
  const provider = resolveTtsProvider({
    elevenLabsConfig: args.elevenLabsConfig ?? null,
    elevenLabsVoiceId,
    settings,
  })
  if (provider === 'elevenlabs' && args.elevenLabsConfig && elevenLabsVoiceId) {
    const client = createElevenLabsClient(args.elevenLabsConfig)
    const engine = resolveElevenLabsEngine(
      args.elevenLabsVoices ?? [],
      elevenLabsVoiceId,
    )
    // Async, not sync (Worker B speed audit): queue the generation
    // and poll for it, so a slow/cold first generation is not cut
    // off by the sync POST's 30 s timeout — the old path turned
    // exactly that case into a text fallback (voice lost). The
    // queue POST itself returns fast, so the 30 s per-attempt
    // timeout still covers it; only the GENERATION waits, inside
    // the remaining webhook route budget. On expiry the job may
    // still be processing, but this dispatch must not outlive the
    // route — return the timeout failure and let the dispatcher
    // fall back to text, exactly like a sync timeout did.
    const elapsedMs = Date.now() - (args.dispatchStartedAtMs ?? Date.now())
    const waitBudgetMs = Math.min(
      AI_VOICE_WAIT_MAX_MS,
      Math.max(
        0,
        AI_VOICE_ROUTE_BUDGET_MS -
          AI_VOICE_PRE_DISPATCH_ALLOWANCE_MS -
          elapsedMs -
          AI_VOICE_SEND_RESERVE_MS,
      ),
    )
    if (waitBudgetMs <= 0) {
      return {
        ok: false,
        code: TTS_PROVIDER_TIMEOUT_CODE,
        message:
          'ElevenLabs TTS timed out while generating the voice note — try again.',
      }
    }
    const queued = await synthesizeElevenLabsVoiceAsync({
      config: args.elevenLabsConfig,
      text,
      voiceId: elevenLabsVoiceId,
      engine,
      accountId,
      client,
    })
    if (!queued.ok) return queued
    const waited = await waitForElevenLabsTts(client, queued.taskId, {
      deadlineMs: waitBudgetMs,
    })
    if (waited.status === 'completed' && waited.audioUrl) {
      return convertElevenLabsMp3ToVoiceNote({
        mp3Url: waited.audioUrl,
        storage,
        accountId,
      })
    }
    if (waited.status === 'failed') {
      return {
        ok: false,
        code: TTS_PROVIDER_ERROR_CODE,
        message: waited.error ?? 'ElevenLabs generation failed.',
      }
    }
    // Deadline expired ('unknown'): the job may still be
    // processing, but this dispatch is out of route budget — fall
    // back to text rather than wait past the webhook's maxDuration
    // and lose the reply entirely.
    return {
      ok: false,
      code: TTS_PROVIDER_TIMEOUT_CODE,
      message:
        'ElevenLabs TTS timed out while generating the voice note — try again.',
    }
  }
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
  // Fast Gemini TTS model first (measured 2026-12-09, same text /
  // voice: ~4–5 s vs ~18–23 s for the 2.5 model, which timed out
  // at 30 s in 3 of 7 calls). The auto-reply path kept the slow
  // model while only the owner-composer route was switched — so
  // every long / explicitly-requested voice reply decided "voice",
  // waited out the 30 s abort, and silently fell back to text
  // (2026-12-09 17:48 incident: lock stored as Fenrir 11 s into
  // the dispatch, reply sent as text 33 s later). One-time
  // fallback to the 2.5 model if the fast one ever 404s (retired /
  // not enabled for the key), mirroring the composer route — a
  // timeout is NOT retried on the slower model, it would only burn
  // another 30 s.
  const fast = await synthesizeVoiceWithFallback({
    settings,
    text,
    candidates,
    storage,
    accountId,
    voiceOverride: voiceName,
    model: GEMINI_TTS_MODEL_FAST,
  })
  if (fast.ok) return fast
  if (
    fast.code === TTS_PROVIDER_ERROR_CODE &&
    fast.message.includes('HTTP 404')
  ) {
    return synthesizeVoiceWithFallback({
      settings,
      text,
      candidates,
      storage,
      accountId,
      voiceOverride: voiceName,
      model: GEMINI_TTS_MODEL,
    })
  }
  return fast
}
