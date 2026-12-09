import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { AiError } from '@/lib/ai/types'
import { getT } from '@/lib/i18n/translate'
import {
  canUseNumberLocate,
  locatePhoneNumbers,
} from '@/lib/payments/number-locate'
import {
  filterNamesForBlur,
  locatePersonNames,
} from '@/lib/payments/name-locate'
import { getBusinessName } from '@/lib/marketing/chat-links'
import { createSupabasePaymentProofsStore } from '@/lib/payments/proofs-store'

const t = getT('Api')

/**
 * POST /api/payments/blur-locate  (agent+)
 *
 * Body: { messageId } — an image message in one of the caller's
 * conversations. Returns the phone-number bounding boxes Gemini
 * vision found on it, so the browser can blur them before the
 * image is downloaded for sharing:
 *
 *   { boxes: [{x_min,y_min,x_max,y_max}], numbers: ["0312…"],
 *     names: ["NAIMAT ULLAH"],
 *     minConfidence: 0.9 | null, noneFound: false }
 *
 * `numbers` are the digits as read (the sender number from the
 * payment_proofs row is handed to the model as a hint when known,
 * so it grounds the right digit string). `names` are the person
 * names to blur — the sender/customer name (the sender name from
 * the proof row is the hint) — with the recipient/business name
 * left out: the receipt must still show the payment reached the
 * business. The business name is derived from the account's
 * WhatsApp profile (`verified_name` via Meta), never hardcoded,
 * and any name matching it is dropped server-side even when the
 * model mislabels its role. `boxes` merges the number boxes and
 * the name boxes; `noneFound` means the model saw neither a phone
 * number nor a blurrable name — the caller must NOT download a
 * "blurred" file then; manual region selection in the viewer is
 * the fallback. Uses the agent-side ai-draft rate-limit buckets:
 * this is an agent action, not a customer-facing reply.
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

    const body = (await request.json().catch(() => ({}))) as {
      messageId?: unknown
    }
    const messageId =
      typeof body.messageId === 'string' && body.messageId.trim()
        ? body.messageId.trim()
        : null
    if (!messageId) {
      return NextResponse.json(
        { error: 'messageId is required.' },
        { status: 400 },
      )
    }

    // RLS scopes the SSR client to the caller's account, so a missing
    // row means "not yours / not found" either way.
    const { data: message, error: msgErr } = await supabase
      .from('messages')
      .select('id, content_type, media_url, media_type')
      .eq('id', messageId)
      .maybeSingle()
    if (msgErr) {
      console.error('[payments/blur-locate] message lookup error:', msgErr)
      return NextResponse.json(
        { error: t('common.failedToLoadConversation') },
        { status: 500 },
      )
    }
    if (!message) {
      return NextResponse.json(
        { error: t('common.notFound') },
        { status: 404 },
      )
    }
    if (
      message.content_type !== 'image' ||
      !message.media_url
    ) {
      return NextResponse.json(
        { error: 'This message is not an image.' },
        { status: 400 },
      )
    }

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      console.error('[payments/blur-locate] loadAiConfig error:', err)
      throw new AiError(t('ai.storedKeyUndecryptable'), {
        code: 'key_decrypt_failed',
        status: 400,
      })
    })
    if (!config || !canUseNumberLocate(config)) {
      return NextResponse.json(
        {
          error:
            'Number locate needs the Gemini AI config (vision is not available for this account).',
          code: 'vision_unavailable',
        },
        { status: 400 },
      )
    }

    // The sender number Phase 2 vision already read off this
    // screenshot, when there is one — a hint, not a claim: the
    // locate still has to see the digits on the image.
    const proofsStore = createSupabasePaymentProofsStore(supabase)
    const proof = await proofsStore
      .findProofByMessageId(messageId)
      .catch(() => null)

    // The account's business name, derived from the WhatsApp
    // profile (Meta `verified_name`) — best effort: when it cannot
    // be resolved, the name locate still distinguishes sender from
    // recipient by role and the verify re-read stays the backstop.
    const businessName = await getBusinessName(supabase, accountId).catch(
      () => null,
    )

    const located = await locatePhoneNumbers({
      apiKey: config.apiKey,
      model: config.model,
      baseUrl: config.baseUrl,
      imageUrl: message.media_url,
      mimeType: message.media_type,
      expectedNumber: proof?.sender_number ?? null,
    })

    // Name locate is best-effort on top of the number locate: a
    // failure here must not take down a number blur that would
    // otherwise succeed — the verify re-read still refuses the
    // download when a sender name stays readable, so the honest bar
    // holds either way. A failure is logged, never silent.
    const locatedNames = await locatePersonNames({
      apiKey: config.apiKey,
      model: config.model,
      baseUrl: config.baseUrl,
      imageUrl: message.media_url,
      mimeType: message.media_type,
      expectedSenderName: proof?.sender_name ?? null,
      businessName,
    }).catch((err) => {
      console.warn('[payments/blur-locate] name locate failed:', err)
      return { names: [], noneFound: true }
    })
    const namesToBlur = filterNamesForBlur(locatedNames.names, businessName)

    const confidences = [
      ...located.numbers.map((n) => n.confidence),
      ...namesToBlur.map((n) => n.confidence),
    ].filter((c): c is number => c !== null)
    return NextResponse.json({
      boxes: [
        ...located.numbers.map((n) => n.box),
        ...namesToBlur.map((n) => n.box),
      ],
      numbers: located.numbers.map((n) => n.digits),
      names: namesToBlur.map((n) => n.name),
      minConfidence:
        confidences.length > 0 ? Math.min(...confidences) : null,
      noneFound:
        located.numbers.length === 0 && namesToBlur.length === 0,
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
