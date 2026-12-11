import { NextResponse, after } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption'
import { getMediaUrl, downloadMedia, blockUsers } from '@/lib/whatsapp/meta-api'
import { engineSendText, loadAccountMetaCredentials } from '@/lib/flows/meta-send'
import {
  createSupabaseSpamStore,
  handleInboundSpamCheck,
} from '@/lib/moderation/spam'
import {
  createSupabaseOrdersWebhookStore,
  handleOrderConfirmIntent,
  handleOrderPaymentProof,
} from '@/lib/orders/webhook'
import {
  createSupabaseSmmWebhookStore,
  handleServiceLinkMessage,
} from '@/lib/smm/webhook'
import { loadAiConfig } from '@/lib/ai/config'
import { createSupabasePaymentProofsStore } from '@/lib/payments/proofs-store'
import { handlePaymentImageAnalysis } from '@/lib/payments/webhook'
import { mirrorInboundMedia } from '@/lib/whatsapp/mirror-inbound-media'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'
import {
  hasUsableIdentity,
  identityDisplayName,
  resolveContactSendTarget,
  resolveInboundIdentity,
  type WaContactPayload,
  type WaIdentity,
} from '@/lib/whatsapp/wa-identity'
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe'
import { reopenClosedConversation } from '@/lib/conversations/reopen'
import { claimFirstInboundMessage } from '@/lib/conversations/first-inbound'
import {
  verifyMetaWebhookSignature,
  verifyTokenMatches,
} from '@/lib/whatsapp/webhook-signature'
import { readCappedBody } from '@/lib/whatsapp/webhook-body'
import { resumeAwaitingReply, runAutomationsForTrigger } from '@/lib/automations/engine'
import { dispatchInboundToFlows } from '@/lib/flows/engine'
import {
  createSupabaseMarketingMenuStore,
  handleMarketingMenu,
} from '@/lib/marketing/inbound-menu'
import { handleOfferMenu, isOfferMenuInput } from '@/lib/marketing/offer-menu'
import { parseReferral } from '@/lib/marketing/attribution'
import { dispatchInboundToAiReply, isAiOverrideEnabled } from '@/lib/ai/auto-reply'
import {
  findDispatchAttempt,
  markDispatchAttempt,
} from '@/lib/ai/dispatch-marker'
import {
  hasAutoReplyUsageAfter,
  hasBotOrOwnerReplyAfter,
  sendKeywordFallbackIfNoReply,
} from '@/lib/ai/keyword-fallback'
import {
  FEMALE_WELCOME_GREETING,
  welcomeGreetingForDisplayName,
} from '@/lib/ai/welcome-greeting'
import { transcribeVoiceNote } from '@/lib/ai/transcribe'
import {
  createSupabaseVoiceOrderingStore,
  handleVoiceOrderTranscript,
} from '@/lib/experience/voice-ordering'
import { maybeAutoPinAiForNewContact } from '@/lib/ai/auto-pin'
import { isSupportConversation } from '@/lib/ai/support'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'
import { sendNewMessagePush } from '@/lib/push/send-push'
import { getT } from '@/lib/i18n/translate'
import {
  applyBroadcastRecipientStatus,
  flagBroadcastReply,
} from '@/lib/whatsapp/broadcast-recipient-webhook'
import {
  handleTemplateWebhookChange,
  isTemplateWebhookField,
} from '@/lib/whatsapp/template-webhook'
import { applyMessageStatus } from '@/lib/whatsapp/message-status-sync'

// The `after()` callback in POST runs within this route's max duration.
// Inbound processing can fan out to per-media Meta verification calls, so
// give it headroom beyond the platform default (Vercel clamps this to the
// plan's ceiling). Tune as needed.
export const maxDuration = 60

// Bound on how long the inbound path waits for the owner's push
// notification before moving on to the AI reply below. `after()`
// keeps the function alive, but a hung FCM call (no client-side
// timeout in `sendNewMessagePush`) would otherwise stall every
// downstream step — flows, automations, and the AI dispatch —
// until the route's maxDuration. The push is notification-only:
// it never gates the reply, so after this long the send is simply
// abandoned (it never throws) and the customer-facing path
// proceeds. 8s is generous for FCM (normally <1s) and small
// against the 60s route budget.
export const INBOUND_PUSH_WAIT_MS = 8000

// Idempotent-retry bounds (dispatch safety net, 2026-12-10).
// A duplicate delivery only re-runs the dispatch pipeline while the
// message is this recent — older duplicates stay the no-op issue
// #367 made them.
export const DUPLICATE_RETRY_MAX_AGE_MS = 2 * 60 * 60 * 1000
// A dispatch-attempt marker newer than this means the first delivery
// may still be in flight (the route's maxDuration is 60 s), so a
// duplicate must not re-run the pipeline yet.
export const DISPATCH_ATTEMPT_FRESH_MS = 60_000

// Welcome "Baat Krein" voice greeting (2026-12-09, goal_9db23a884ac1):
// the AH Vision Welcome Flow's live id (verified 2026-12-09) and its
// single button's reply_id. If the flow is ever recreated, the new
// flow id must be copied here — a stale id fails safe (no greeting,
// never a greeting for the wrong flow).
export const WELCOME_FLOW_ID = '5102a084-9d53-4ab3-becb-ac9950778ebe'
export const WELCOME_BAAT_KREIN_REPLY_ID = 'btn3'
/**
 * Gender-neutral greeting for an unknown/unresolvable display name.
 * It IS the "ji" wording — the same two sentences as the female
 * greeting — because "ji" is a respectful, gender-neutral address
 * ("sir" is never used for an unknown customer). Sent in the
 * account default voice: the dispatcher resolves it when the
 * caller passes no voiceName.
 */
export const NEUTRAL_WELCOME_GREETING = FEMALE_WELCOME_GREETING

// Lazy-initialized to avoid build-time crash when env vars are missing
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
  }
  return _adminClient
}

interface WhatsAppMessage {
  id: string
  /**
   * Sender's phone number. **Optional since Meta's username rollout** —
   * a sender who has adopted a WhatsApp username and has no recent
   * interaction history with this business arrives with no phone number
   * at all, identified only by `from_user_id` (issue #519). See
   * `@/lib/whatsapp/wa-identity`.
   */
  from?: string
  /** Sender's business-scoped user ID (BSUID). */
  from_user_id?: string
  /** Sender's portfolio-level BSUID. */
  from_parent_user_id?: string
  timestamp: string
  type: string
  text?: { body: string }
  image?: { id: string; mime_type: string; caption?: string }
  video?: { id: string; mime_type: string; caption?: string }
  document?: { id: string; mime_type: string; filename?: string; caption?: string }
  audio?: { id: string; mime_type: string }
  sticker?: { id: string; mime_type: string }
  location?: { latitude: number; longitude: number; name?: string; address?: string }
  reaction?: { message_id: string; emoji: string }
  /**
   * Set when the customer taps a button or list row on an interactive
   * message we sent. `button_reply.id` / `list_reply.id` is whatever id
   * we put on the button/row when sending — the Flows engine uses this
   * to advance the per-contact run.
   */
  interactive?: {
    type: 'button_reply' | 'list_reply'
    button_reply?: { id: string; title: string }
    list_reply?: { id: string; title: string; description?: string }
  }
  /**
   * Set when the customer taps a QUICK_REPLY button on a *template*
   * message — a broadcast, or any template send. Meta uses a different
   * envelope from `interactive` above: `type: 'button'`, the label in
   * `button.text`, and the payload configured on the template's button
   * in `button.payload` (Meta's own template editor doesn't ask for a
   * payload and mirrors the label into it).
   */
  button?: { text?: string; payload?: string }
  /** Present when the customer swipe-replies to one of our messages. */
  context?: { id: string }
  /**
   * Present when the customer arrived from a click-to-WhatsApp ad.
   * `source_id` / `source_type` identify the ad or page object and
   * `ctwa_clid` is the click id — stored on the conversation row by
   * the ad-attribution capture below (Phase 3, feature 14).
   */
  referral?: {
    source_url?: string
    source_id?: string
    source_type?: string
    headline?: string
    body?: string
    ctwa_clid?: string
  }
  /**
   * Why Meta could not hand this message over. Set on a `type:
   * 'unsupported'` delivery — a view-once photo, a poll, a disappearing
   * message, or anything sent from an old or unofficial WhatsApp build.
   * The content is NOT included on such a delivery and cannot be fetched
   * afterwards, so this reason is the only thing there is to keep.
   */
  errors?: MetaError[]
}

/**
 * One entry of an `errors` array, as Meta sends it. Appears on a failed
 * *status* (why our outbound message bounced) and on an inbound *message*
 * Meta could not hand over — a `type: 'unsupported'` delivery carries the
 * reason here and no content at all.
 */
interface MetaError {
  code: number
  title: string
  message?: string
  error_data?: { details?: string }
  href?: string
}

interface WhatsAppWebhookEntry {
  id: string
  changes: Array<{
    value: {
      messaging_product: string
      metadata: {
        display_phone_number: string
        phone_number_id: string
      }
      contacts?: Array<{
        profile: { name?: string; username?: string }
        /** Absent for a username-only sender — see WhatsAppMessage.from. */
        wa_id?: string
        user_id?: string
        parent_user_id?: string
      }>
      messages?: WhatsAppMessage[]
      statuses?: Array<{
        id: string
        status: string
        timestamp: string
        recipient_id: string
        /**
         * Only present when `status === 'failed'`. Meta's reason for the
         * failure — `code` is a stable numeric error code (e.g. 131049),
         * `title` a short label, `error_data.details` the human-readable
         * explanation. See #535.
         */
        errors?: MetaError[]
      }>
    }
    field: string
  }>
}

// GET - Webhook verification
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const mode = searchParams.get('hub.mode')
    const challenge = searchParams.get('hub.challenge')
    const verifyToken = searchParams.get('hub.verify_token')

    if (mode !== 'subscribe' || !challenge || !verifyToken) {
      return NextResponse.json(
        { error: 'Missing verification parameters' },
        { status: 400 }
      )
    }

    // Fetch all whatsapp configs to check verify tokens
    const { data: configs, error: configError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('id, verify_token')

    if (configError || !configs) {
      console.error('Error fetching configs for verification:', configError)
      return NextResponse.json(
        { error: 'Verification failed' },
        { status: 403 }
      )
    }

    // Check if any config's verify_token matches. Also collect the
    // matching row so we can opportunistically upgrade its token to
    // GCM if it was still in the legacy CBC format.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let matchedConfig: any = null
    for (const config of configs) {
      if (!config.verify_token) continue
      try {
        if (verifyTokenMatches(decrypt(config.verify_token), verifyToken)) {
          matchedConfig = config
          break
        }
      } catch {
        // Malformed / wrong-key token row — skip it and keep checking.
      }
    }

    if (matchedConfig) {
      // Fire-and-forget GCM upgrade. Safe to run on every subscribe
      // since it's a no-op once the column is already GCM.
      if (isLegacyFormat(matchedConfig.verify_token)) {
        void supabaseAdmin()
          .from('whatsapp_config')
          .update({ verify_token: encrypt(verifyToken) })
          .eq('id', matchedConfig.id)
          .then(({ error }: { error: unknown }) => {
            if (error) {
              console.warn(
                '[webhook] verify_token GCM upgrade failed:',
                (error as { message?: string })?.message ?? error,
              )
            }
          })
      }
      // Return challenge as plain text
      return new Response(challenge, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      })
    }

    return NextResponse.json(
      { error: 'Verification token mismatch' },
      { status: 403 }
    )
  } catch (error) {
    console.error('Error in webhook GET verification:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

// POST - Receive messages
export async function POST(request: Request) {
  // Read raw body first so we can HMAC-verify the exact bytes Meta
  // signed. request.json() would re-encode and break the signature.
  const rawBody = await readCappedBody(request)
  if (rawBody === null) {
    console.warn('[webhook] rejected oversized payload')
    return NextResponse.json({ error: 'Payload too large' }, { status: 413 })
  }
  const signature = request.headers.get('x-hub-signature-256')

  if (!verifyMetaWebhookSignature(rawBody, signature)) {
    // 401 (not 200) — we want Meta's delivery dashboard to show failures
    // loudly if a misconfiguration causes signatures to stop matching,
    // rather than silently eating events.
    console.warn('[webhook] rejected request with invalid signature')
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  let body: { entry?: WhatsAppWebhookEntry[] }
  try {
    body = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  // Process AFTER the response so we ack Meta within their ~20s timeout
  // (a slow ack triggers Meta retries + duplicate inserts), while still
  // guaranteeing the work runs to completion.
  //
  // This MUST use `after()` rather than a detached `processWebhook(body)`
  // promise: on serverless platforms (we run on Vercel) the function can
  // be frozen or terminated the moment the response is sent, so a floating
  // promise's DB writes are not guaranteed to finish. That dropped a
  // non-deterministic *subset* of inbound messages — contacts/conversations
  // were created but the message insert never landed, leaving conversations
  // that show in the inbox with an empty thread, and no logs to explain it
  // (see issue #301). `after()` hands the callback to the runtime, which
  // keeps the function alive until it resolves (within the route's
  // maxDuration).
  after(async () => {
    try {
      await processWebhook(body)
    } catch (error) {
      console.error('Error processing webhook:', error)
    }
  })

  return NextResponse.json({ status: 'received' }, { status: 200 })
}

async function resolveAccountForPhoneNumber(
  phoneNumberId: string | undefined
): Promise<string | null> {
  if (!phoneNumberId) return null
  const { data, error } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('account_id')
    .eq('phone_number_id', phoneNumberId)

  if (error) {
    console.error('Error resolving account for status update:', phoneNumberId, error)
    return null
  }
  if (!data || data.length !== 1) {
    console.error(
      `Status update for phone_number_id ${phoneNumberId} matched ${data?.length ?? 0} configs; message statuses skipped`
    )
    return null
  }
  return data[0].account_id
}

function metaTimestampToIso(timestamp: string): string | null {
  const seconds = Number.parseInt(timestamp, 10)
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null
}

async function processWebhook(body: { entry?: WhatsAppWebhookEntry[] }) {
  if (!body.entry) return

  for (const entry of body.entry) {
    for (const change of entry.changes) {
      // Template-lifecycle events (status / quality / components
      // updates from Meta) come in on a different change.field and
      // have a different value shape — route them through the
      // dedicated handler. Skip the messaging branches below so we
      // don't try to read message-shaped fields off a template event.
      // `entry.id` is the WABA id for template events — the handler
      // needs it to resolve the owning account when the template has
      // no local row yet (#534).
      if (isTemplateWebhookField(change.field)) {
        await handleTemplateWebhookChange(
          {
            field: change.field,
            value: change.value as unknown,
            wabaId: entry.id,
          },
          supabaseAdmin(),
        )
        continue
      }

      const value = change.value

      // Handle status updates
      if (value.statuses) {
        const statusAccountId = await resolveAccountForPhoneNumber(
          value.metadata?.phone_number_id
        )
        for (const status of value.statuses) {
          await handleStatusUpdate(status, statusAccountId)
        }
      }

      // Handle incoming messages
      if (!value.messages || !value.contacts) continue

      const phoneNumberId = value.metadata.phone_number_id

      // Find user's config by phone_number_id. `.single()` returns
      // PGRST116 for both 0 rows AND ≥2 rows — distinguish them so
      // operators see the real cause in logs. ≥2 rows shouldn't happen
      // post-migration 013 (UNIQUE constraint), but a row created
      // before the constraint, or a race, would still surface here.
      const { data: configRows, error: configError } = await supabaseAdmin()
        .from('whatsapp_config')
        .select('*')
        .eq('phone_number_id', phoneNumberId)

      if (configError) {
        console.error(
          'Error fetching whatsapp_config for phone_number_id:',
          phoneNumberId,
          configError
        )
        continue
      }

      if (!configRows || configRows.length === 0) {
        console.error('No config found for phone_number_id:', phoneNumberId)
        continue
      }

      if (configRows.length > 1) {
        console.error(
          `Multiple configs (${configRows.length}) found for phone_number_id:`,
          phoneNumberId,
          '— inbound message dropped. Resolve duplicates so each number maps to a single account.',
          'Account owners:',
          configRows.map((r: { account_id: string; user_id: string }) => `${r.account_id} (admin ${r.user_id})`)
        )
        continue
      }

      const config = configRows[0]

      const decryptedAccessToken = decrypt(config.access_token)

      for (let i = 0; i < value.messages.length; i++) {
        const message = value.messages[i]
        const contact = value.contacts[i] || value.contacts[0]

        await processMessage(
          message,
          contact,
          // Tenancy — drives every contact / conversation lookup
          // and the engines' active-row dispatch.
          config.account_id,
          // Audit / sender-of-record — used as the user_id on row
          // inserts that need it for NOT NULL FK compliance. Always
          // the admin who saved the WhatsApp config.
          config.user_id,
          decryptedAccessToken,
          // Default ON: the column is NOT NULL DEFAULT TRUE, but a row
          // read before migration 039 lands would have it undefined,
          // and losing attachments is the failure mode worth avoiding.
          config.mirror_inbound_media !== false
        )
      }
    }
  }
}

async function handleStatusUpdate(
  status: {
    id: string
    status: string
    timestamp: string
    recipient_id: string
    errors?: MetaError[]
  },
  accountId: string | null
) {
  // Meta's reason for a failed send (#535). Only read on `failed`; a
  // later non-failed status for the same wamid leaves the error
  // columns alone rather than clearing them, so the reason survives.
  const failure =
    status.status === 'failed' && status.errors?.[0]
      ? {
          code: status.errors[0].code,
          title: status.errors[0].title,
          details: status.errors[0].error_data?.details ?? null,
        }
      : null

  if (failure) {
    console.warn(
      `WhatsApp message ${status.id} failed: [${failure.code}] ${failure.title}` +
        (failure.details ? ` — ${failure.details}` : '')
    )
  }

  const advancedMessages = accountId
    ? await applyMessageStatus(supabaseAdmin(), accountId, {
        wamid: status.id,
        status: status.status,
        failure,
        statusAt: metaTimestampToIso(status.timestamp),
      })
    : []

  // Webhook fan-out for this status change happens at the END of this
  // handler (after the broadcast mirror below), so a slow subscriber
  // endpoint can't delay the broadcast_recipients update.

  // 2) Mirror onto broadcast_recipients via whatsapp_message_id
  //    (added in migration 003). The aggregate trigger on
  //    broadcast_recipients re-derives the parent broadcast's
  //    sent/delivered/read/failed counts automatically.
  await applyBroadcastRecipientStatus(supabaseAdmin(), {
    whatsappMessageId: status.id,
    status: status.status,
    occurredAt: new Date(parseInt(status.timestamp) * 1000).toISOString(),
    failure,
  })

  // 3) Webhook fan-out for messages we store (inbox / API sends).
  //    Runs last so a slow subscriber can't delay the mirrors above.
  if (!accountId) return
  for (const advanced of advancedMessages) {
    await dispatchWebhookEvent(
      supabaseAdmin(),
      accountId,
      'message.status_updated',
      {
        whatsapp_message_id: status.id,
        conversation_id: advanced.conversation_id,
        status: status.status,
      }
    )
  }
}

/**
 * Flip the contact's most recent broadcast recipient row to `replied`
 * when it was sent within the reply window and isn't already replied.
 *
 * Runs on a best-effort basis — failures here must not break the
 * main inbound-message flow, so errors are swallowed with a log.
 */
async function flagBroadcastReplyIfAny(accountId: string, contactId: string) {
  try {
    await flagBroadcastReply(supabaseAdmin(), accountId, contactId)
  } catch (err) {
    console.error('flagBroadcastReplyIfAny failed:', err)
  }
}

/**
 * Resolve a Meta-side message_id into the matching internal UUID, scoped
 * to one conversation. Returns null when we never received the parent
 * (e.g. a swipe-reply to a message older than this CRM install).
 */
async function lookupInternalIdByMetaId(
  metaId: string,
  conversationId: string
): Promise<string | null> {
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('message_id', metaId)
    .eq('conversation_id', conversationId)
    .maybeSingle()
  if (error) {
    console.error('[webhook] lookupInternalIdByMetaId failed:', error.message)
    return null
  }
  return data?.id ?? null
}

/**
 * Persist an inbound reaction. WhatsApp reactions are not new messages —
 * they're per-(target, actor) state. We upsert / delete on
 * `message_reactions`, never write a row into `messages`.
 *
 * Best-effort: a missing parent (we never received it) is logged and
 * skipped so the webhook still acks 200 to Meta.
 */
async function handleReaction(
  message: WhatsAppMessage,
  conversationId: string,
  contactId: string
) {
  const reaction = message.reaction
  if (!reaction?.message_id) return

  const targetInternalId = await lookupInternalIdByMetaId(
    reaction.message_id,
    conversationId
  )
  if (!targetInternalId) {
    console.warn(
      '[webhook] reaction target message not found; skipping',
      reaction.message_id
    )
    return
  }

  // Empty emoji = removal (per Meta's Cloud API spec).
  if (!reaction.emoji) {
    const { error: delError } = await supabaseAdmin()
      .from('message_reactions')
      .delete()
      .eq('message_id', targetInternalId)
      .eq('actor_type', 'customer')
      .eq('actor_id', contactId)
    if (delError) {
      console.error('[webhook] reaction delete failed:', delError.message)
    }
    return
  }

  const { error: upsertError } = await supabaseAdmin()
    .from('message_reactions')
    .upsert(
      {
        message_id: targetInternalId,
        conversation_id: conversationId,
        actor_type: 'customer',
        actor_id: contactId,
        emoji: reaction.emoji,
      },
      { onConflict: 'message_id,actor_type,actor_id' }
    )
  if (upsertError) {
    console.error('[webhook] reaction upsert failed:', upsertError.message)
  }
}

interface InboundDispatchContext {
  accountId: string
  configOwnerUserId: string
  contact: ContactRow
  conversationId: string
  /** Meta message id (wamid). */
  messageId: string
  /** ISO timestamp of the inbound (receivedAt). */
  receivedAt: string
  /** Parsed content text (null for media without a caption). */
  contentText: string | null
  contentType: string
  interactiveReplyId: string | null
  /** Raw Meta text body, for the inboundText fallback. */
  messageTextBody?: string
  isFirstInboundMessage: boolean
  aiAutoPinned: boolean
  contactWasCreated: boolean
  spamBlocked: boolean
  menuConsumed: boolean
}

/**
 * The dispatch pipeline for one inbound message: offer menu
 * (Order Now / See Prices) → flow runner →
 * Welcome "Baat Krein" greeting → automations → AI auto-reply →
 * keyword fallback. Runs after the message insert and the
 * already-done side effects (unread bump, FCM push) on the fresh
 * path; the idempotent-retry path calls it directly, skipping
 * those side effects. Extracted from processMessage so both paths
 * run exactly the same pipeline (dispatch safety net, 2026-12-10).
 */
async function runInboundDispatch(ctx: InboundDispatchContext) {
  const {
    accountId,
    configOwnerUserId,
    contact,
    conversationId,
    messageId,
    receivedAt,
    contentText,
    contentType,
    interactiveReplyId,
    messageTextBody,
    isFirstInboundMessage,
    aiAutoPinned,
    contactWasCreated,
    spamBlocked,
    menuConsumed,
  } = ctx

  // ============================================================
  // Offer menu (Order Now / See Prices, 2026-12-11).
  //
  // Template quick-reply buttons carry no payload, so their taps
  // arrive with interactive_reply_id = the button title. Before
  // this handler nothing claimed those ids: no flow trigger, no
  // automation reply_ids, and the AI gate deliberately skips
  // non-`ai_` taps — the customer tapped and got silence.
  //
  // Stateless code handler (marketing-menu pattern), run BEFORE
  // flow dispatch so an unrelated active flow run (e.g. Welcome
  // parked at send_buttons) cannot hijack/reprompt the tap, and
  // so it works whether AI is on, off, or owner-took-over — the
  // customer explicitly tapped a menu button. A consumed tap
  // suppresses flows, content automations and AI exactly like a
  // flow-consumed message; relationship triggers below still
  // fire (new-lead tag/assign is not a customer-facing reply).
  // Spam-blocked contacts never reach it.
  // ============================================================
  let offerConsumed = false
  if (!spamBlocked && !menuConsumed) {
    try {
      const offerResult = await handleOfferMenu({
        accountId,
        userId: configOwnerUserId,
        contactId: contact.id,
        conversationId,
        interactiveReplyId,
        text: contentText ?? messageTextBody ?? null,
      })
      offerConsumed = offerResult.consumed
    } catch (err) {
      console.error('[webhook] offer menu failed:', err)
      // A matched input whose handler threw may already have sent;
      // consuming prevents a second responder. Unmatched inputs
      // fall through exactly as before.
      offerConsumed = isOfferMenuInput(
        interactiveReplyId,
        contentText ?? messageTextBody ?? null,
      )
    }
  }

  // ============================================================
  // Flow runner dispatch.
  //
  // If the runner consumes the message (it either advanced an active
  // run or started a new one), we suppress the `new_message_received`
  // + `keyword_match` automation triggers for this inbound. Customer
  // is navigating the bot menu, not sending a fresh trigger word
  // that should fork into automations.
  //
  // The relationship-level triggers (`new_contact_created`,
  // `first_inbound_message`) still fire even when consumed — those
  // are about WHO is messaging, not what they said.
  //
  // Awaited (not fire-and-forget) because we need the `consumed`
  // result before deciding whether to dispatch automations. The
  // runner has its own try/catch and never throws. Accounts with
  // no active flows take the runner's early-exit "no_match" path
  // basically for free (one indexed SELECT for the active run).
  // ============================================================
  // A contact the spam check just blocked never reaches the runner:
  // the business can no longer message them, so no flow step should
  // try. Treated as consumed so automations stand down too. Same for
  // a message the marketing menu consumed above.
  const flowResult = spamBlocked || menuConsumed || offerConsumed
    ? { consumed: true }
    : await dispatchInboundToFlows({
    accountId,
    userId: configOwnerUserId,
    contactId: contact.id,
    conversationId: conversationId,
    message:
      interactiveReplyId
        ? {
            kind: 'interactive_reply',
            reply_id: interactiveReplyId,
            reply_title: contentText ?? '',
            meta_message_id: messageId,
          }
        : {
            kind: 'text',
            text: contentText ?? messageTextBody ?? '',
            meta_message_id: messageId,
          },
    isFirstInboundMessage,
  })
  const flowConsumed = flowResult.consumed

  // Welcome "Baat Krein" voice greeting (2026-12-09, goal_9db23a884ac1):
  // when a customer taps "Baat Krein" on the Welcome Flow's menu, the
  // AI answers with a ONE-TIME forced voice-note greeting in a
  // gender-matched Gemini voice — the tap otherwise gets NO reply
  // (the flow advances to its `end` node, which sends nothing, and
  // the AI gate below skips interactive taps). The greeting runs
  // through `dispatchInboundToAiReply` with a forced greeting, so
  // every eligibility gate there still applies — this bypasses the
  // flow-consumed / interactive-tap gates only, not the
  // dispatcher's own gates.
  //
  // Trigger check — ALL of these must hold:
  //   - the tap's reply_id is exactly "btn3" (the Welcome Flow's
  //     "Baat Krein" button; "btn3" alone is generic — an inactive
  //     legacy automation "Button: Order" also uses it — so the id
  //     is never matched on its own),
  //   - the flow runner consumed the tap AND completed the run
  //     (`outcome: "completed"` — the tap advanced send_buttons →
  //     end; an unmatched tap, a reprompt, or a handoff ends in a
  //     different outcome and greets nothing), and
  //   - the completed run belongs to the Welcome Flow
  //     (`flow_runs.flow_id === WELCOME_FLOW_ID`, read back from the
  //     run row — `dispatchInboundToFlows` returns the run id but
  //     not the flow id).
  // A second tap on the same (already completed) run never greets
  // again: with no active run the runner returns `no_match`
  // (consumed false); a Meta redelivery of the same tap is dropped
  // earlier by the idempotent-insert replay guard, and a
  // `duplicate_inbound_ignored` outcome is not "completed".
  if (
    !spamBlocked &&
    interactiveReplyId === WELCOME_BAAT_KREIN_REPLY_ID &&
    flowResult.consumed === true &&
    flowResult.outcome === 'completed' &&
    typeof flowResult.flow_run_id === 'string'
  ) {
    const { data: welcomeRun } = await supabaseAdmin()
      .from('flow_runs')
      .select('flow_id')
      .eq('id', flowResult.flow_run_id)
      .maybeSingle()
    if (welcomeRun?.flow_id === WELCOME_FLOW_ID) {
      // Gender from the contact's display name (`contacts.name`
      // primary, WhatsApp username secondary); unknown → null, which
      // takes the neutral "ji" greeting in the account default voice
      // — a gender is NEVER guessed.
      const greeting = welcomeGreetingForDisplayName(
        contact.name ?? contact.wa_username,
      )
      await dispatchInboundToAiReply({
        accountId,
        conversationId: conversationId,
        contactId: contact.id,
        configOwnerUserId,
        inboundMessageId: messageId,
        // Only text + voice cross into the dispatcher — the
        // inferred gender itself stays here (the dispatcher takes
        // plain `{ text, voiceName }` data, never a gender label).
        forcedVoiceGreeting: greeting
          ? { text: greeting.text, voiceName: greeting.voiceName }
          : {
              text: NEUTRAL_WELCOME_GREETING,
            },
      })
    }
  }

  // Fire any automations that react to this webhook event. All dispatches
  // run here (not earlier) so the contact, conversation, and inbound
  // message all exist before any step — including send_message — runs.
  // Fire-and-forget: a slow or failing automation must not block the
  // webhook's 200 OK response to Meta.
  const inboundText = contentText ?? messageTextBody ?? ''

  // An automation parked at a "wait for reply" Send Buttons / Send List
  // step takes this message as its reply — a tap or typed text — and
  // continues from the step after the send. Like a Flow consuming the
  // message, that suppresses the content-level triggers and AI reply
  // below so the customer doesn't get a second bot answering. Runs
  // BEFORE the trigger dispatch so the message that parks a run can
  // never also resume it. Flows still win: only checked if no flow
  // consumed the message. Never throws.
  const automationConsumed = flowConsumed
    ? false
    : await resumeAwaitingReply({
        accountId,
        contactId: contact.id,
        context: {
          message_text: inboundText,
          conversation_id: conversationId,
          interactive_reply_id: interactiveReplyId ?? undefined,
        },
      })
  const contentConsumed = flowConsumed || automationConsumed

  // Support mode: a contact tagged "Support" is in an AI support chat
  // (started by tapping Support in the welcome menu). The keyword /
  // new-message automations would double-reply next to Gemini, and the
  // Inbound Tag & Route automation would re-assign the thread to a
  // human mid-chat (which mutes the bot), so the content-level triggers
  // are skipped for these contacts. Interactive (button/list) triggers
  // still fire — the customer can tap Services / Prices / Order
  // mid-chat — and relationship triggers still fire. Fail-open: a
  // failed lookup behaves exactly like today.
  const supportMode = await isSupportConversation(
    supabaseAdmin(),
    accountId,
    contact.id,
  )

  // Per-chat AI toggle: the user pinned AI ON for this conversation
  // (inbox header switch / Resume AI). Same double-reply hazard as
  // support mode — the dispatcher lifts the automation stand-down
  // there, so the content-level triggers are skipped here too, for
  // the same reason and with the same fail-open behaviour.
  const aiOverride = await isAiOverrideEnabled(
    supabaseAdmin(),
    conversationId,
  )

  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
    | 'interactive_reply'
  )[] = []
  // Content-level triggers are suppressed when a flow or a waiting
  // automation consumed the message — see the comment blocks above.
  if (!contentConsumed) {
    // Also suppressed for support-mode contacts and pinned-on chats
    // (see above).
    if (!supportMode && !aiOverride) {
      automationTriggers.push('new_message_received', 'keyword_match')
    }
    // Interactive tap → fire the interactive_reply trigger too (only
    // meaningful when a button/list reply actually arrived). Enables
    // automation-only chained menus; when a Flow owns the menu it will
    // have consumed the reply and this is skipped.
    if (interactiveReplyId) {
      automationTriggers.push('interactive_reply')
    }
  }
  // new_contact_created fires only when the webhook just auto-created the
  // contact row. first_inbound_message fires whenever this is the contact's
  // first-ever customer-sent message — a superset that also catches
  // manually-imported contacts sending for the first time. We dispatch both
  // so users can pick whichever semantic they want; an automation that
  // listens to only one trigger runs only when that trigger matches.
  if (contactWasCreated) automationTriggers.unshift('new_contact_created')
  if (isFirstInboundMessage) automationTriggers.unshift('first_inbound_message')
  // Awaited — not fire-and-forget. We're inside the route's `after()`
  // block, which only keeps the function alive for promises it can see, so
  // a detached dispatch can be frozen part-way through: the log row is
  // inserted, then the steps never run. That is issue #301's failure mode
  // recurring one level down, and it's what issue #409 reported as runs
  // logging zero steps. `runAutomationsForTrigger` owns its own try/catch
  // and never throws; the `.catch` is belt-and-braces so one trigger
  // type's failure can't skip the rest of the loop.
  for (const triggerType of automationTriggers) {
    await runAutomationsForTrigger({
      accountId,
      triggerType,
      contactId: contact.id,
      context: {
        message_text: inboundText,
        conversation_id: conversationId,
        // Only set on interactive taps; drives the interactive_reply
        // trigger's exact-id match.
        interactive_reply_id: interactiveReplyId ?? undefined,
      },
    }).catch((err) => console.error('[automations] dispatch failed:', err))
  }

  // AI auto-reply. Runs for plain-text inbound — and for voice notes
  // (audio), which the AI layer transcribes with Gemini and answers in
  // English — that the deterministic flow runner did NOT consume (flows
  // win over the LLM), and only when the account has enabled it. Awaited
  // inside `after()` (same reason as the webhook dispatch below);
  // `dispatchInboundToAiReply` owns its eligibility gates + try/catch
  // and never throws.
  //
  // One exception: a contact's first-ever message in a pinned-on chat —
  // manually pinned, or just auto-pinned above — IS answered even
  // though the Welcome Flow consumed it. The flow already sent the
  // welcome image + voice note + menu, and the AI reply lands after
  // them, opening the text conversation (the user ordered the bot to
  // answer the very first message). Without this the auto-pin would
  // only start working from the customer's second message.
  //
  // Second path — AI interactive taps (goal_79d2a946dcc9): a tap on a
  // button the AI itself sent. AI-sent buttons carry ids prefixed
  // `ai_` (src/lib/ai/interactive-reply.ts, e.g. `ai_service_tiktok`,
  // `ai_order_confirm_yes`); the tap's button title was persisted as
  // content_text by parseMessageContent, so `dispatchInboundToAiReply`
  // — which answers the latest inbound message's content_text —
  // answers it exactly as if the customer had typed the title.
  // Flows and automations match taps on exact author-configured ids
  // (matchReplyId in src/lib/flows/engine.ts, the `interactive_reply`
  // trigger in src/lib/automations/engine.ts), and none author `ai_`
  // ids, so an unconsumed `ai_` tap belongs to the AI. The tap is
  // dispatched ONLY when nothing consumed it first (`!contentConsumed`,
  // which already folds in the flow runner, a parked automation's
  // resumeAwaitingReply, and the marketing menu via flowConsumed): a
  // consumed tap never double-fires. The first-inbound auto-pin
  // exception above does NOT extend to `ai_` taps — a flow-consumed
  // tap stays consumed even in an auto-pinned chat. Every other
  // interactive tap keeps today's behaviour: no AI dispatch via this
  // gate (flows / automations handle it). The Welcome "Baat Krein"
  // forced-greeting path above is untouched (`btn3` is not `ai_`).
  const isAiInteractiveTap =
    typeof interactiveReplyId === 'string' &&
    interactiveReplyId.startsWith('ai_')
  // Track whether the dispatcher was actually invoked: the keyword
  // fallback below must only fire when it was (a flow-consumed
  // message the dispatcher never saw is a deliberate non-reply, not
  // a dispatch failure).
  let aiDispatchInvoked = false
  if (
    !spamBlocked &&
    ((!interactiveReplyId &&
      (!contentConsumed || (isFirstInboundMessage && aiAutoPinned)) &&
      (inboundText.trim() || contentType === 'audio')) ||
      (isAiInteractiveTap && !contentConsumed))
  ) {
    aiDispatchInvoked = true
    await dispatchInboundToAiReply({
      accountId,
      conversationId,
      contactId: contact.id,
      configOwnerUserId,
      // Lets the bot show "typing…" (and mark the message read) while
      // the reply is generated.
      inboundMessageId: messageId,
    })
  }

  // Keyword fallback (dispatch safety net, 2026-12-10) — last resort.
  // When the dispatcher was invoked but no reply exists afterwards
  // (it died before the model call, or the model call / send failed
  // inside its own try/catch), answer with a keyword-matched service
  // reply instead of staying silent. The fallback itself re-checks
  // for a bot/owner reply immediately before sending, so it can
  // never double-send. Skipped entirely when the dispatcher was
  // never invoked (flow legitimately consumed the message).
  if (aiDispatchInvoked) {
    await sendKeywordFallbackIfNoReply(supabaseAdmin(), {
      accountId,
      conversationId,
      contactId: contact.id,
      userId: configOwnerUserId,
      inboundMessageId: messageId,
      inboundText,
      inboundCreatedAt: receivedAt,
    })
  }

}

/**
 * Idempotent-retry re-processing (dispatch safety net, 2026-12-10).
 *
 * A Meta retry of a delivery whose first attempt died after the
 * message insert but before the AI dispatch used to be dropped as
 * a no-op — the customer stayed unanswered with no second chance
 * (failure mode 3 in the Dill Sa Dill Tak investigation). On a
 * duplicate delivery, re-run the dispatch pipeline once when:
 *   - the message is recent (< DUPLICATE_RETRY_MAX_AGE_MS), and
 *   - no bot/owner reply exists after it, and
 *   - the dispatch-attempt marker is absent or older than the
 *     route's maxDuration (a fresh marker means the first delivery
 *     may still be in flight — Meta will retry again if it died).
 * The marker and auto_reply-usage signals are logged for diagnosis
 * but do NOT block the retry: a marker with no reply means the
 * first attempt died mid-dispatch (exactly the case to recover),
 * and a usage row with no reply means the model ran but the send
 * failed (the customer still got nothing). The retry re-checks for
 * a bot reply immediately before dispatching, and writes its own
 * marker so a further duplicate sees a fresh attempt.
 * Skips the already-done side effects: message insert, unread
 * bump, FCM push. Returns true when the pipeline was re-run.
 */
async function maybeRetryUndispatchedInbound(args: {
  accountId: string
  configOwnerUserId: string
  contact: ContactRow
  conversationId: string
  messageId: string
  contentText: string | null
  contentType: string
  interactiveReplyId: string | null
  messageTextBody?: string
}): Promise<boolean> {
  const db = supabaseAdmin()
  // 1. Load the existing row — the first delivery's insert won.
  const { data: existing, error: lookupError } = await db
    .from('messages')
    .select('id, created_at')
    .eq('conversation_id', args.conversationId)
    .eq('message_id', args.messageId)
    .maybeSingle()
  const row = existing as { id: string; created_at: string } | null
  if (lookupError || !row) {
    console.info(
      '[webhook] duplicate inbound: existing row not found, ignoring:',
      args.messageId,
    )
    return false
  }
  // 2. Recency bound.
  const ageMs = Date.now() - new Date(row.created_at).getTime()
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > DUPLICATE_RETRY_MAX_AGE_MS) {
    console.info(
      '[webhook] duplicate inbound too old to re-process, ignoring:',
      args.messageId,
    )
    return false
  }
  // 3. Dispatch evidence (diagnostic — see the doc comment above).
  const [attempt, replied, usageRan] = await Promise.all([
    findDispatchAttempt(db, { messageId: row.id }),
    hasBotOrOwnerReplyAfter(db, {
      conversationId: args.conversationId,
      after: row.created_at,
    }),
    hasAutoReplyUsageAfter(db, {
      conversationId: args.conversationId,
      after: row.created_at,
    }),
  ])
  console.info('[webhook] duplicate inbound dispatch evidence:', {
    meta_message_id: args.messageId,
    marker: attempt ? attempt.attemptedAt : null,
    bot_or_owner_replied: replied,
    auto_reply_usage: usageRan,
  })
  if (replied) return false
  if (attempt) {
    const attemptAgeMs = Date.now() - new Date(attempt.attemptedAt).getTime()
    if (Number.isFinite(attemptAgeMs) && attemptAgeMs < DISPATCH_ATTEMPT_FRESH_MS) {
      console.info(
        '[webhook] duplicate inbound: first delivery may still be in flight, ignoring:',
        args.messageId,
      )
      return false
    }
  }
  // 4. Re-check for a bot reply immediately before dispatching.
  if (
    await hasBotOrOwnerReplyAfter(db, {
      conversationId: args.conversationId,
      after: row.created_at,
    })
  ) {
    return false
  }
  // 5. Mark this retry as a dispatch attempt too, so a further
  // duplicate sees a fresh marker and does not pile on.
  await markDispatchAttempt(db, {
    accountId: args.accountId,
    conversationId: args.conversationId,
    messageId: row.id,
    metaMessageId: args.messageId,
  })
  // 6. Re-run the dispatch pipeline (flow + AI). Spam / orders /
  // marketing already ran on the first delivery; a spam-blocked
  // contact is re-checked via is_blocked, and the first-inbound
  // auto-pin does not re-apply on a retry.
  await runInboundDispatch({
    accountId: args.accountId,
    configOwnerUserId: args.configOwnerUserId,
    contact: args.contact,
    conversationId: args.conversationId,
    messageId: args.messageId,
    receivedAt: row.created_at,
    contentText: args.contentText,
    contentType: args.contentType,
    interactiveReplyId: args.interactiveReplyId,
    messageTextBody: args.messageTextBody,
    isFirstInboundMessage: false,
    aiAutoPinned: false,
    contactWasCreated: false,
    spamBlocked: args.contact.is_blocked === true,
    menuConsumed: false,
  })
  return true
}

async function processMessage(
  message: WhatsAppMessage,
  contact: WaContactPayload | undefined,
  // Tenancy. Resolved from the matched whatsapp_config row; every
  // contact / conversation / message row created downstream is
  // stamped with this so any member of the account can see it.
  accountId: string,
  // Sender-of-record for inserts that need a NOT NULL user_id FK
  // (contacts, conversations). Always the admin who saved the
  // WhatsApp config; the choice is arbitrary post-017 but stable.
  configOwnerUserId: string,
  accessToken: string,
  // Per-account opt-out for the inbound-media mirror (migration 039).
  // See parseMessageContent for what it turns off.
  mirrorMedia: boolean
) {
  // Phone number OR business-scoped user ID — Meta sends only the
  // latter for a sender who has adopted a WhatsApp username (#519).
  const identity = resolveInboundIdentity(message, contact)
  if (!hasUsableIdentity(identity)) {
    // Neither key present. Creating a row anyway would mean an
    // unreachable contact that can never be matched again, so drop the
    // delivery loudly instead of silently accumulating them.
    console.error(
      '[webhook] inbound message carries neither a phone number nor a BSUID; skipping:',
      message.id
    )
    return
  }

  // Find or create contact
  const contactOutcome = await findOrCreateContact(
    accountId,
    configOwnerUserId,
    identity
  )
  if (!contactOutcome) return
  const contactRecord = contactOutcome.contact

  // Find or create conversation
  const convResult = await findOrCreateConversation(
    accountId,
    configOwnerUserId,
    contactRecord.id
  )
  if (!convResult) return
  const conversation = convResult.conversation

  // Emit conversation.created as soon as the thread is opened — BEFORE
  // the reaction short-circuit below — so a conversation first opened by
  // a reaction still fires the event, and a subscriber always sees the
  // thread open before its first message.received.
  if (convResult.created) {
    await dispatchWebhookEvent(supabaseAdmin(), accountId, 'conversation.created', {
      conversation_id: conversation.id,
      contact_id: contactRecord.id,
    })
  }

  // Ad attribution (Phase 3, feature 14) — capture half. A message
  // arriving from a click-to-WhatsApp ad carries `referral`; store it
  // on the conversation the first time only, so the attribution
  // dashboard can group customers and orders by ad. Best-effort and
  // fail-open: migration 076's columns may not be applied yet, in
  // which case the update errors (PGRST204) and is swallowed here —
  // the webhook must never break over attribution. `findOrCreateConversation`
  // selects `*`, so a stored value is visible on the next inbound.
  const referral = parseReferral(message)
  if (
    referral &&
    !(conversation as { ad_source_id?: string | null }).ad_source_id
  ) {
    try {
      const { error: attrError } = await supabaseAdmin()
        .from('conversations')
        .update({
          ad_source_id: referral.sourceId,
          ad_source_type: referral.sourceType,
          ad_ctwa_clid: referral.ctwaClid,
        })
        .eq('id', conversation.id)
      if (attrError) {
        console.warn(
          '[webhook] ad attribution store failed (continuing):',
          attrError.message,
        )
      }
    } catch (err) {
      console.warn('[webhook] ad attribution store failed (continuing):', err)
    }
  }

  // Reactions short-circuit here — they aren't messages. We never insert
  // into `messages`, never bump unread_count, never update last_message_text.
  // Done before parseMessageContent so the media-URL fetch is skipped.
  if (message.type === 'reaction') {
    await handleReaction(message, conversation.id, contactRecord.id)
    return
  }

  // Parse message content based on type
  const {
    contentText,
    mediaUrl,
    mediaType,
    interactiveReplyId,
    errorCode,
    errorTitle,
    errorDetails,
  } = await parseMessageContent(
    message,
    accessToken,
    mirrorMedia ? { accountId } : null
  )

  // Resolve swipe-reply context if present. A missing parent is fine —
  // we just store NULL and the UI renders the message without a quote.
  let replyToInternalId: string | null = null
  if (message.context?.id) {
    replyToInternalId = await lookupInternalIdByMetaId(
      message.context.id,
      conversation.id
    )
    if (!replyToInternalId) {
      console.warn(
        '[webhook] reply context parent not found:',
        message.context.id
      )
    }
  }

  // Insert message — field names MUST match the messages table schema
  // (see supabase/migrations/001_initial_schema.sql):
  //   conversation_id, sender_type, content_type, content_text,
  //   media_url, media_type, template_name, message_id, status,
  //   created_at

  // The messages.content_type CHECK constraint (widened in migration 010
  // to add 'interactive' for button/list taps) allows:
  //   text, image, document, audio, video, location, template, interactive
  // Map incoming WhatsApp types that aren't in that list to the closest
  // allowed value so the INSERT doesn't fail with a constraint error.
  const ALLOWED_CONTENT_TYPES = new Set([
    'text', 'image', 'document', 'audio', 'video',
    'location', 'template', 'interactive',
  ])
  const contentType = ALLOWED_CONTENT_TYPES.has(message.type)
    ? message.type
    : message.type === 'sticker'
      ? 'image'         // stickers are images
      : message.type === 'button'
        ? 'interactive' // template quick-reply tap (issue #478)
        : 'text'        // reaction, unknown → text fallback

  const receivedAt = new Date(parseInt(message.timestamp) * 1000).toISOString()

  // Idempotent insert. Meta retries webhook deliveries (a slow ack, a
  // transient 5xx), and each retry replays the exact same message.id. The
  // unique index on (conversation_id, message_id) added in migration 037
  // makes a replay conflict; `ignoreDuplicates` turns that into an ON
  // CONFLICT DO NOTHING, and the `.select()` then returns the inserted row
  // ONLY on a genuine first insert — an empty result means this delivery
  // was a replay. This is the single idempotency boundary that must sit
  // BEFORE the unread bump and all downstream fan-out below (issue #367).
  const { data: insertedRows, error: msgError } = await supabaseAdmin()
    .from('messages')
    .upsert(
      {
        conversation_id: conversation.id,
        sender_type: 'customer',
        content_type: contentType,
        content_text: contentText,
        media_url: mediaUrl,
        // Meta's MIME type for the attachment (migration 039). Was
        // discarded before, which forced the download path to guess an
        // extension from the fetched blob — impossible to do until the
        // bytes had already been fetched successfully.
        media_type: mediaType,
        message_id: message.id,
        status: 'delivered',
        created_at: receivedAt,
        reply_to_message_id: replyToInternalId,
        // Only populated for content_type='interactive'. Migration 010 added
        // the column; null for every other content_type so existing inserts
        // behave identically.
        interactive_reply_id: interactiveReplyId,
        // Non-null only for a `type: 'unsupported'` delivery, where they
        // hold Meta's reason. Inbound rows are never status='failed', so
        // the thread's delivery-failure banner (which gates on that) is
        // unaffected; these are here so the reason survives and can be
        // queried.
        error_code: errorCode,
        error_title: errorTitle,
        error_details: errorDetails,
      },
      { onConflict: 'conversation_id,message_id', ignoreDuplicates: true }
    )
    .select('id')

  if (msgError) {
    console.error('Error inserting message:', msgError)
    return
  }

  // Replayed delivery: the message already exists, so acknowledge it as a
  // no-op. Returning here is what keeps a retry from double-bumping unread,
  // re-advancing flows, re-firing automations, re-invoking AI handling, and
  // re-dispatching public webhooks (issue #367).
  //
  // EXCEPTION (dispatch safety net, 2026-12-10): when the first delivery
  // died after the insert and never reached the AI dispatch, the customer
  // is still waiting with no reply and no second chance. A Meta retry is
  // that second chance — re-run the dispatch pipeline once when the
  // message is recent, never dispatched, and no one replied. The retry
  // skips the already-done side effects (unread bump, FCM push, insert).
  if (!insertedRows || insertedRows.length === 0) {
    const retried = await maybeRetryUndispatchedInbound({
      accountId,
      configOwnerUserId,
      contact: contactRecord,
      conversationId: conversation.id,
      messageId: message.id,
      contentText,
      contentType,
      interactiveReplyId,
      messageTextBody: message.text?.body,
    })
    console.info(
      retried
        ? '[webhook] duplicate inbound re-processed (first delivery never dispatched):'
        : '[webhook] duplicate inbound message ignored (idempotent replay):',
      message.id
    )
    return
  }

  // Dispatch-attempt marker (dispatch safety net, 2026-12-10): written
  // immediately after the idempotent insert succeeds and BEFORE the
  // flow / AI dispatch, so a missing marker proves the dispatch never
  // ran. Best-effort — it never throws and never blocks the dispatch.
  await markDispatchAttempt(supabaseAdmin(), {
    accountId,
    conversationId: conversation.id,
    messageId: insertedRows[0].id as string,
    metaMessageId: message.id,
  })

  const isFirstInboundMessage = await claimFirstInboundMessage(
    supabaseAdmin(),
    conversation,
    receivedAt
  )

  // Auto-ON chatbot for new contacts (2026-12-08): a contact's
  // first-ever inbound message pins AI ON for the thread — the same
  // field writes as flipping the per-chat switch by hand — so the bot
  // answers that message and keeps answering while the conversation
  // is active (the per-conversation reply cap is already removed, so
  // there is no 5/10-minute limit to enforce: it replies to every
  // inbound until the user takes over). Runs BEFORE the flow dispatch
  // so the pin is visible to the override lookup and the AI dispatcher
  // below. Best-effort: a failed pin just means today's behaviour.
  // Respects an explicit pause and the account-level master switch
  // (`ai_configs.auto_pin_new_contacts`, default ON). Only ever for a
  // first-ever inbound — an existing contact messaging again is never
  // auto-pinned.
  const aiAutoPinned = isFirstInboundMessage
    ? await maybeAutoPinAiForNewContact(
        supabaseAdmin(),
        accountId,
        conversation.id,
      )
    : false

  // Update conversation. The unread bump is done DB-side (migration 037's
  // bump_conversation_on_inbound) rather than as a read-modify-write of the
  // snapshot loaded above: two inbound messages for the same conversation
  // can process concurrently, and computing `snapshot + 1` in the app let
  // both reads see the same value and write the same increment, losing one
  // (issue #369). The RPC increments in a single UPDATE and refreshes the
  // last-message summary in the same statement.
  const { error: convError } = await supabaseAdmin().rpc(
    'bump_conversation_on_inbound',
    {
      p_conversation_id: conversation.id,
      p_last_message_text: contentText || `[${message.type}]`,
    }
  )

  if (convError) {
    console.error('Error updating conversation:', convError)
  }

  // A customer writing again re-opens the thread (issue #409). Kept as a
  // separate conditional statement rather than a `status` field on the
  // update above so the write can be gated on the row's CURRENT status in
  // SQL — see the helper for why that matters.
  await reopenClosedConversation(supabaseAdmin(), conversation)

  // Push notification to the account's registered Android devices
  // (WA CRM Inbox app). Best-effort — we are inside the route's
  // after() block, so the runtime keeps the function alive until
  // the send finishes. Fires for every genuine inbound customer
  // message: replays return earlier (issue #367) and reactions never
  // reach here, so a customer can never double-notify. The send itself
  // never throws — a missing Firebase key or a failed FCM call just
  // means no push, never a broken webhook.
  //
  // Bounded wait (INBOUND_PUSH_WAIT_MS): the push is addressed to
  // the OWNER's phone, so it must never be the thing a customer's
  // AI reply waits on. FCM has no client-side timeout, so without
  // the race a hung Firebase call would stall the AI dispatch below
  // until maxDuration. A timed-out push is abandoned, not retried.
  await Promise.race([
    sendNewMessagePush({
      accountId,
      title: contactRecord.name || identityDisplayName(identity),
      body: contentText || `[${message.type}]`,
      conversationId: conversation.id,
      // Internal row id (non-empty here: replays returned above), so
      // the app can dedupe the push against the realtime INSERT.
      messageId: insertedRows[0].id as string,
    }),
    new Promise((resolve) =>
      setTimeout(resolve, INBOUND_PUSH_WAIT_MS),
    ),
  ])

  // If this contact was a recent broadcast recipient, flag the reply
  // so the broadcast's `replied_count` advances (via the aggregate
  // trigger installed in migration 003).
  await flagBroadcastReplyIfAny(accountId, contactRecord.id)

  // Spam auto-block (feature 7): abusive-keyword check on inbound
  // customer TEXT only, after the message is stored and before flow /
  // AI dispatch. Offence 1 sends ONE warning; offence 2 auto-blocks
  // via the Meta Block Users API. Fail-open: any error inside the
  // check logs and the message continues to flows / AI exactly as
  // before. A contact blocked by this step skips flow + automation +
  // AI dispatch below — the business can no longer message them, so
  // answering would only fail at Meta.
  let spamBlocked = false
  if (message.type === 'text' && contentText) {
    try {
      const spamResult = await handleInboundSpamCheck({
        store: createSupabaseSpamStore(supabaseAdmin()),
        accountId,
        contactId: contactRecord.id,
        conversationId: conversation.id,
        isBlocked: contactRecord.is_blocked === true,
        text: contentText,
        warningText: getT('Spam')('warning'),
        sendWarning: async (warningText) => {
          // Reuses the Flows engine's text sender (same one the AI
          // auto-reply uses): phone-variant retry + DB persistence.
          await engineSendText({
            accountId,
            userId: configOwnerUserId,
            conversationId: conversation.id,
            contactId: contactRecord.id,
            text: warningText,
          })
        },
        blockContact: async () => {
          // Mirrors /api/whatsapp/block: Meta is the source of truth.
          // Block Users takes E.164 with a leading "+"; the send
          // target is digits-only. BSUID targets pass through.
          const sendTarget = resolveContactSendTarget(contactRecord)
          if (!sendTarget) return false
          const blockUser = sendTarget.isPhone
            ? `+${sendTarget.target.replace(/^\+/, '')}`
            : sendTarget.target
          const { phoneNumberId } = await loadAccountMetaCredentials(
            supabaseAdmin(),
            accountId,
          )
          const result = await blockUsers({
            phoneNumberId,
            accessToken,
            users: [blockUser],
          })
          // Meta answers 200 even when the user was refused (24h
          // rule) — the refusal rides in failed_users.
          return result.failed.length === 0
        },
      })
      spamBlocked = spamResult.action === 'blocked'
    } catch (err) {
      console.error('[webhook] spam check failed (continuing):', err)
    }
  }

  // ============================================================
  // Orders (feature 2) — payment-proof capture + order-confirm
  // auto-create. Runs after the message is stored and the spam
  // check, before flow / AI dispatch. Fail-open by design: the
  // handlers swallow their own errors and log, and this block is
  // wrapped in try/catch too, so an orders failure can never break
  // message delivery.
  // ============================================================
  try {
    const ordersStore = createSupabaseOrdersWebhookStore(supabaseAdmin())
    const storedMessageId = insertedRows[0]?.id as string | undefined
    if (contentType === 'image' && storedMessageId) {
      const openOrder = await handleOrderPaymentProof(ordersStore, {
        conversationId: conversation.id,
        messageId: storedMessageId,
      })
      // Payments & Orders (Phase 2, features 1–4) — payment-proof
      // vision analysis. Fail-open: the handler never throws, and a
      // missing/undecryptable AI config just means vision is
      // unavailable. Never auto-confirms a payment — it only records
      // the analysis and flags the order for the agent.
      const aiConfig = await loadAiConfig(supabaseAdmin(), accountId).catch(
        () => null,
      )
      await handlePaymentImageAnalysis(
        createSupabasePaymentProofsStore(supabaseAdmin()),
        aiConfig,
        {
          accountId,
          conversationId: conversation.id,
          contactId: contactRecord.id,
          messageId: storedMessageId,
          imageUrl: mediaUrl,
          mimeType: mediaType,
          openOrder,
          contactPhone: contactRecord.phone || identity.phone || null,
        },
      )
    } else if (message.type === 'text' && contentText) {
      await handleOrderConfirmIntent(ordersStore, {
        accountId,
        userId: configOwnerUserId,
        conversationId: conversation.id,
        contactId: contactRecord.id,
        text: contentText,
      })
      // SMM manual-order queue (Feature 9) — when a payment is
      // confirmed for an order and the customer then sends a service
      // link, queue a manual-order entry. Never consumes or
      // reclassifies the message: it still flows on to flows /
      // automations / AI exactly as before.
      await handleServiceLinkMessage(
        createSupabaseSmmWebhookStore(supabaseAdmin()),
        {
          accountId,
          conversationId: conversation.id,
          contactId: contactRecord.id,
          text: contentText,
        },
      )
    }
  } catch (err) {
    console.error('[webhook] orders hook failed (continuing):', err)
  }

  // ============================================================
  // Marketing self-service menu (Phase 3, features 9–11) —
  // "menu" text, FAQ keywords, catalog search, and the
  // mkt_menu_* / mkt_faq_* interactive taps. Runs after the
  // orders hook and BEFORE flow dispatch, following the same
  // consume pattern: a consumed message skips flows, automations
  // and AI exactly like a flow-consumed one. Fail-open: any error
  // here (missing config, Meta send failure) just means the
  // message falls through to flows / AI as before.
  // ============================================================
  let menuConsumed = false
  try {
    const { phoneNumberId } = await loadAccountMetaCredentials(
      supabaseAdmin(),
      accountId,
    )
    const sendTarget = resolveContactSendTarget(contactRecord)
    if (sendTarget) {
      const menuResult = await handleMarketingMenu({
        db: createSupabaseMarketingMenuStore(supabaseAdmin()),
        accountId,
        conversationId: conversation.id,
        contact: contactRecord,
        to: sendTarget.target,
        phoneNumberId,
        accessToken,
        text: contentText,
        interactiveReplyId,
        isFirstInbound: isFirstInboundMessage,
      })
      menuConsumed = menuResult.consumed
    }
  } catch (err) {
    console.error('[webhook] marketing menu failed (continuing):', err)
    menuConsumed = false
  }

  // Dispatch pipeline (flow runner → automations → AI auto-reply
  // → keyword fallback). Extracted to runInboundDispatch so the
  // idempotent-retry path below re-runs exactly the same pipeline.
  await runInboundDispatch({
    accountId,
    configOwnerUserId,
    contact: contactRecord,
    conversationId: conversation.id,
    messageId: message.id,
    receivedAt,
    contentText,
    contentType,
    interactiveReplyId,
    messageTextBody: message.text?.body,
    isFirstInboundMessage,
    aiAutoPinned,
    contactWasCreated: contactOutcome.wasCreated,
    spamBlocked,
    menuConsumed,
  })

  // ============================================================
  // Voice ordering (Phase 4, feature 14) — a customer sends a
  // voice note to order. Runs AFTER the AI dispatch above, so it
  // runs after transcription in sequence — but note the
  // transcript itself is NOT shared: dispatchInboundToAiReply
  // keeps its transcript as a local variable and returns void,
  // so this hook re-transcribes the same voice note with the
  // same Gemini helper (one extra Gemini call per voice note).
  // A future optimisation is to persist the AI layer's
  // transcript on the message row and read it here instead.
  // The hook creates an ORDER DRAFT only — never a real order,
  // never an auto-confirm — and payment confirmations fall
  // through to the AI/payment flow untouched (the hook's guard
  // reuses the inbound-menu payment-confirmation wording).
  // Fail-open: any failure here is logged and the webhook's
  // 200 OK to Meta is unaffected. Skipped for spam-blocked
  // contacts, and when the media URL is the relative
  // /api/whatsapp/media proxy path (mirroring off) — the AI
  // layer cannot fetch that server-side either.
  // ============================================================
  if (!spamBlocked && contentType === 'audio' && mediaUrl && !mediaUrl.startsWith('/')) {
    try {
      const aiConfig = await loadAiConfig(
        supabaseAdmin(),
        accountId,
        { requireActive: false },
      ).catch(() => null)
      const isGemini =
        aiConfig?.provider === 'openai_compatible' &&
        (aiConfig.baseUrl ?? '').includes('generativelanguage.googleapis.com')
      if (isGemini && aiConfig) {
        const transcript = await transcribeVoiceNote({
          apiKey: aiConfig.apiKey,
          model: aiConfig.model,
          baseUrl: aiConfig.baseUrl,
          audioUrl: mediaUrl,
          mimeType: mediaType || 'audio/ogg',
        })
        const orderResult = await handleVoiceOrderTranscript({
          db: createSupabaseVoiceOrderingStore(supabaseAdmin()),
          accountId,
          conversationId: conversation.id,
          contactId: contactRecord.id,
          transcript,
        })
        if (orderResult.created) {
          console.log(
            `[webhook] voice order draft created: ${orderResult.draftId}`,
          )
        }
      }
    } catch (err) {
      console.error('[webhook] voice ordering failed (continuing):', err)
    }
  }

  // message.received webhook (public API). Awaited — not fire-and-forget
  // — because we're inside the route's `after()` block, which only keeps
  // the function alive for promises it can see; a detached promise could
  // be frozen before it delivers. `dispatchWebhookEvent` early-exits
  // when the account has no matching endpoint and never throws.
  // (conversation.created is emitted earlier, right after the thread is
  // opened.)
  await dispatchWebhookEvent(supabaseAdmin(), accountId, 'message.received', {
    conversation_id: conversation.id,
    contact_id: contactRecord.id,
    whatsapp_message_id: message.id,
    content_type: contentType,
    text: contentText,
  })
}

async function parseMessageContent(
  message: WhatsAppMessage,
  accessToken: string,
  // Tenancy + opt-out for the media mirror. Null disables mirroring
  // entirely, which is what the account-level toggle does.
  mirror: { accountId: string } | null
): Promise<{
  contentText: string | null
  mediaUrl: string | null
  mediaType: string | null
  /**
   * For interactive button / list replies: the stable id of the tapped
   * option (whatever we put on the button when sending). Used by the
   * Flows engine to advance the per-contact run; persisted to
   * `messages.interactive_reply_id` so the inbox bubble can render the
   * tap with the right affordance. Null for everything else.
   */
  interactiveReplyId: string | null
  /**
   * Meta's account of a message it could not hand over, from the
   * `errors[0]` on a `type: 'unsupported'` delivery. All three are null
   * for every type we understand. Persisted to `messages.error_code` /
   * `error_title` / `error_details` — the columns migration 042 added for
   * failed outbound statuses, which hold the same shape of data.
   */
  errorCode: number | null
  errorTitle: string | null
  errorDetails: string | null
}> {
  // getMediaUrl signature is (mediaId, accessToken) — earlier code had
  // the args swapped, so every verification hit an invalid Meta URL and
  // fell through to the catch block, leaving mediaUrl as null. That's
  // why images showed up as empty bubbles in the inbox.
  //
  // Beyond verifying, this is where inbound media gets COPIED into the
  // `chat-media` bucket (issue #466). Meta deletes media ~30 days after
  // receipt, so the `/api/whatsapp/media/<id>` proxy URL we used to
  // store is a pointer with an expiry date on it — every inbound
  // attachment silently became "Photo unavailable" a month later.
  // Mirroring stores a durable public URL instead.
  //
  // The mirror is strictly best-effort. `mirrorInboundMedia` swallows
  // its own failures and returns null, and we fall back to the proxy
  // URL — a webhook that throws would have Meta retry the delivery and
  // re-run everything downstream, which is a far worse outcome than an
  // attachment that expires.
  const verifyAndBuildUrl = async (
    mediaId: string,
    fileName?: string | null
  ): Promise<string | null> => {
    try {
      const info = await getMediaUrl({ mediaId, accessToken })

      if (mirror) {
        const mirrored = await mirrorInboundMedia({
          storage: supabaseAdmin().storage,
          accountId: mirror.accountId,
          mediaId,
          downloadUrl: info.url,
          accessToken,
          mimeType: info.mimeType,
          fileSize: info.fileSize,
          fileName,
          messageTimestamp: message.timestamp,
        })
        if (mirrored) return mirrored
      }

      return `/api/whatsapp/media/${mediaId}`
    } catch (error) {
      console.error(
        `Failed to verify media ${mediaId} with Meta:`,
        error instanceof Error ? error.message : error
      )
      return null
    }
  }

  // Default shape — each case overrides only the fields it cares about.
  // Keeps the new `interactiveReplyId` field DRY across every return site.
  const empty: {
    contentText: string | null
    mediaUrl: string | null
    mediaType: string | null
    interactiveReplyId: string | null
    errorCode: number | null
    errorTitle: string | null
    errorDetails: string | null
  } = {
    contentText: null,
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
    // Only the `unsupported` fallback below fills these in; every other
    // type leaves them null, exactly as before.
    errorCode: null,
    errorTitle: null,
    errorDetails: null,
  }

  switch (message.type) {
    case 'text':
      return { ...empty, contentText: message.text?.body || null }

    case 'image':
      if (message.image?.id) {
        return {
          ...empty,
          contentText: message.image.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.image.id),
          mediaType: message.image.mime_type,
        }
      }
      return empty

    case 'video':
      if (message.video?.id) {
        return {
          ...empty,
          contentText: message.video.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.video.id),
          mediaType: message.video.mime_type,
        }
      }
      return empty

    case 'document':
      if (message.document?.id) {
        return {
          ...empty,
          contentText:
            message.document.caption || message.document.filename || null,
          // The sender's own filename becomes the mirrored object's
          // name, so saving the attachment yields `invoice.pdf` even
          // when a caption displaced the filename in content_text.
          mediaUrl: await verifyAndBuildUrl(
            message.document.id,
            message.document.filename
          ),
          mediaType: message.document.mime_type,
        }
      }
      return empty

    case 'audio':
      if (message.audio?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.audio.id),
          mediaType: message.audio.mime_type,
        }
      }
      return empty

    case 'sticker':
      // Stickers are images under the hood. Treat them as such so the
      // MessageBubble renders the <img>. The caller maps the DB
      // content_type to 'image' for the CHECK constraint.
      if (message.sticker?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.sticker.id),
          mediaType: message.sticker.mime_type,
        }
      }
      return empty

    case 'location':
      if (message.location) {
        const loc = message.location
        const locationText = [loc.name, loc.address, `${loc.latitude},${loc.longitude}`]
          .filter(Boolean)
          .join(' - ')
        return { ...empty, contentText: locationText }
      }
      return empty

    case 'reaction':
      return { ...empty, contentText: message.reaction?.emoji || null }

    case 'interactive': {
      // The customer tapped a reply button or a list row on a message
      // we previously sent. Meta delivers `interactive.button_reply` for
      // 3-button messages and `interactive.list_reply` for list messages.
      // Use the human-readable title as contentText so the inbox bubble
      // renders the tap legibly ("Existing customer"), and stash the
      // stable id separately so the Flows engine can route on it.
      const reply =
        message.interactive?.button_reply ?? message.interactive?.list_reply
      if (reply?.id) {
        return {
          ...empty,
          contentText: reply.title || reply.id,
          interactiveReplyId: reply.id,
        }
      }
      return { ...empty, contentText: '[Interactive reply]' }
    }

    case 'button': {
      // Quick-reply tap on a TEMPLATE message. Meta delivers these under
      // their own `button` envelope rather than `interactive` above, so
      // without this case they fell through to `default` and landed in
      // the inbox as "[Unsupported message type: button]" with a null
      // interactiveReplyId — which also meant the Flows engine and the
      // `interactive_reply` automation trigger never saw the tap, so
      // nothing chained off a broadcast reply (issue #478).
      //
      // `payload` is the stable value (the analogue of
      // `button_reply.id`); `text` is the visible label. Prefer the
      // payload for routing and the label for display, each falling
      // back to the other since a template may carry only one.
      const payload = message.button?.payload || null
      const label = message.button?.text || null
      return {
        ...empty,
        contentText: label || payload,
        interactiveReplyId: payload || label,
      }
    }

    default: {
      // Meta hands over `type: 'unsupported'` when WhatsApp itself cannot
      // represent what the customer sent — a view-once photo, a poll, a
      // disappearing message, or anything from an old or unofficial build.
      // No content comes with it and there is no endpoint to fetch it
      // later, so `errors[0]` is the only account of what happened. It was
      // dropped here, leaving agents with a bare "[Unsupported message
      // type: unsupported]" and nothing to act on. Keep the reason both in
      // the visible text and in the same three columns a failed outbound
      // status uses, so it is readable and queryable (issue #535 added
      // them for exactly this kind of loss).
      const reason = message.errors?.[0]
      const detail =
        reason?.error_data?.details || reason?.message || reason?.title
      return {
        ...empty,
        contentText: detail
          ? `[Unsupported message type: ${message.type} — ${detail}]`
          : `[Unsupported message type: ${message.type}]`,
        errorCode: reason?.code ?? null,
        errorTitle: reason?.title ?? null,
        errorDetails: reason?.error_data?.details ?? reason?.message ?? null,
      }
    }
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any

interface ContactOutcome {
  contact: ContactRow
  /** True when this call created the row; drives new_contact_created
   *  automation dispatch in processMessage. */
  wasCreated: boolean
}

/**
 * Look a contact up by BSUID. Exact match on the column backing
 * migration 040's unique index — no fuzzy matching, because a BSUID is
 * an opaque identifier with exactly one correct spelling.
 */
async function findContactByWaUserId(
  accountId: string,
  waUserId: string
): Promise<ContactRow | null> {
  const { data, error } = await supabaseAdmin()
    .from('contacts')
    .select('*')
    .eq('account_id', accountId)
    .eq('wa_user_id', waUserId)
    .maybeSingle()

  if (error) {
    console.error('[webhook] BSUID contact lookup failed:', error.message)
    return null
  }
  return data ?? null
}

/**
 * Fields worth writing back onto a contact we just matched, given what
 * this delivery told us. Returns null when nothing changed, so the
 * common case costs no UPDATE.
 *
 * The BSUID backfill is the important one: it stamps the id onto a
 * contact we have only ever known by phone, so the NEXT message from
 * that person — which may well arrive with no phone number at all —
 * still resolves to this same row instead of forking a new one.
 * Likewise a phone backfill upgrades a BSUID-only contact the moment
 * Meta discloses the number, making them reachable by every existing
 * phone-based code path.
 */
function contactIdentityPatch(
  existing: ContactRow,
  identity: WaIdentity
): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {}

  // Only ever from a label Meta actually supplied. `identityDisplayName`
  // falls back to the phone number / BSUID, which is the right choice
  // for a brand-new row but would clobber an agent's hand-edited name
  // on every inbound message from a contact with no WhatsApp profile
  // name.
  const name = identity.name || identity.waUsername
  if (name && name !== existing.name) patch.name = name

  if (identity.waUserId && identity.waUserId !== existing.wa_user_id) {
    patch.wa_user_id = identity.waUserId
  }
  if (
    identity.waParentUserId &&
    identity.waParentUserId !== existing.wa_parent_user_id
  ) {
    patch.wa_parent_user_id = identity.waParentUserId
  }
  if (identity.waUsername && identity.waUsername !== existing.wa_username) {
    patch.wa_username = identity.waUsername
  }
  // Only ever fills a blank. An existing number is left alone — the
  // send path's variant retry already owns correcting it, and Meta's
  // formatting differences are not a reason to rewrite it.
  if (identity.phone && !normalizePhone(existing.phone ?? '')) {
    patch.phone = identity.phone
  }

  return Object.keys(patch).length > 0 ? patch : null
}

async function findOrCreateContact(
  accountId: string,
  configOwnerUserId: string,
  identity: WaIdentity
): Promise<ContactOutcome | null> {
  // BSUID first when we have one. It's stable per (user, business
  // portfolio) and, unlike the phone number, Meta will keep sending it
  // — so it's the key that survives a customer adopting a username.
  let existingContact: ContactRow | null = identity.waUserId
    ? await findContactByWaUserId(accountId, identity.waUserId)
    : null

  // Fall back to the phone. The same helper backs the manual contact form
  // and CSV import, so all three paths agree on what "same number"
  // means (issue #212).
  if (!existingContact && identity.phone) {
    existingContact = await findExistingContact(
      supabaseAdmin(),
      accountId,
      identity.phone,
    )
  }

  if (existingContact) {
    const patch = contactIdentityPatch(existingContact, identity)
    if (patch) {
      const { data: updated, error: updateError } = await supabaseAdmin()
        .from('contacts')
        .update({ ...patch, updated_at: new Date().toISOString() })
        .eq('id', existingContact.id)
        .select()
        .maybeSingle()

      if (updateError) {
        // A BSUID backfill can lose a race with a concurrent delivery
        // that already claimed it for another row. Not fatal — the
        // message still belongs to the contact we matched.
        console.error(
          '[webhook] contact identity backfill failed:',
          updateError.message
        )
      } else if (updated) {
        existingContact = updated
      }
    }
    return { contact: existingContact, wasCreated: false }
  }

  // Create new contact. account_id is the tenancy column;
  // user_id is the NOT NULL FK audit column (no inbound message
  // has a single "user who created" it — we attribute to the
  // WhatsApp config owner as a stable default).
  //
  // `phone` stays NOT NULL in the schema, so a BSUID-only sender is
  // stored with '' — which migration 022's partial unique index
  // tolerates, and migration 040's BSUID index is what keeps them
  // unique instead.
  const { data: newContact, error: createError } = await supabaseAdmin()
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      phone: identity.phone,
      name: identityDisplayName(identity),
      wa_user_id: identity.waUserId,
      wa_parent_user_id: identity.waParentUserId,
      wa_username: identity.waUsername,
    })
    .select()
    .single()

  if (createError) {
    // Lost a race: a concurrent inbound delivery (or another path)
    // created this contact between our lookup and insert, and a unique
    // index (022's phone, or 040's BSUID) rejected the duplicate.
    // Re-resolve the existing row instead of dropping the message.
    if (isUniqueViolation(createError)) {
      const raced = identity.waUserId
        ? await findContactByWaUserId(accountId, identity.waUserId)
        : null
      if (raced) return { contact: raced, wasCreated: false }
      if (identity.phone) {
        const racedByPhone = await findExistingContact(
          supabaseAdmin(),
          accountId,
          identity.phone
        )
        if (racedByPhone) return { contact: racedByPhone, wasCreated: false }
      }
    }
    console.error('Error creating contact:', createError)
    return null
  }

  return { contact: newContact, wasCreated: true }
}

async function findOrCreateConversation(
  accountId: string,
  configOwnerUserId: string,
  contactId: string,
) {
  // Look for an existing conversation in this account, oldest-first.
  //
  // We deliberately do NOT use `.single()` here. `.single()` errors on
  // *both* 0 rows and ≥2 rows, and the old code treated any error as
  // "none found" and inserted a new row. So once two conversations
  // existed for a contact (from a race — Meta retries a delivery, or a
  // batch fans out to concurrent runs), every subsequent inbound
  // message errored on the lookup and created yet another conversation,
  // snowballing into a wall of duplicate chats (issue #363).
  //
  // Ordering oldest-first and taking one row makes the lookup resolve to
  // the same canonical survivor the dedup migration (036) keeps, so any
  // pre-existing duplicates converge instead of compounding.
  const { data: existingRows, error: findError } = await supabaseAdmin()
    .from('conversations')
    .select('*')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .order('created_at', { ascending: true })
    .limit(1)

  if (findError) {
    console.error('Error finding conversation:', findError)
    return null
  }

  if (existingRows && existingRows.length > 0) {
    return { conversation: existingRows[0], created: false }
  }

  // Create new conversation. Same tenancy + audit split as
  // findOrCreateContact above.
  const { data: newConv, error: createError } = await supabaseAdmin()
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      contact_id: contactId,
    })
    .select()
    .single()

  if (createError) {
    // Lost a race: a concurrent inbound delivery created the
    // conversation between our lookup and insert, and the unique index
    // (migration 036) rejected the duplicate. Re-resolve the winning
    // row instead of dropping the message — mirrors findOrCreateContact.
    if (isUniqueViolation(createError)) {
      const { data: raced } = await supabaseAdmin()
        .from('conversations')
        .select('*')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .order('created_at', { ascending: true })
        .limit(1)
      if (raced && raced.length > 0) {
        return { conversation: raced[0], created: false }
      }
    }
    console.error('Error creating conversation:', createError)
    return null
  }

  return { conversation: newConv, created: true }
}
