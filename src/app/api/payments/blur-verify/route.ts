import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { AiError } from '@/lib/ai/types'
import { getT } from '@/lib/i18n/translate'
import {
  analyzePaymentScreenshotFromBytes,
  canUseGeminiVision,
  MAX_PAYMENT_IMAGE_BYTES,
} from '@/lib/payments/vision'
import { isBusinessName, namesMatch } from '@/lib/payments/name-locate'
import { getBusinessName } from '@/lib/marketing/chat-links'

const t = getT('Api')

/**
 * POST /api/payments/blur-verify  (agent+)
 *
 * Body: { imageBase64, mimeType, blurredNames? } — the blurred
 * image bytes, as produced by the browser. Re-reads them with
 * payment vision and reports whether any phone number or sender
 * name is still readable:
 *
 *   { verified: true, numbersFound: [], namesFound: [] }  — safe to share
 *   { verified: false, numbersFound: ["03…"], namesFound: ["…"] } — do NOT share
 *
 * `blurredNames` is the list of names the caller blurred (from the
 * locate step). When it is supplied, a name the re-read finds only
 * fails verification when it matches one of the blurred names —
 * the recipient/business name stays visible on purpose, so
 * "any readable name" would false-fail on it. When it is absent
 * (the manual region path, which never ran locate), any readable
 * name fails unless it matches the account's business name
 * (`verified_name` from the WhatsApp profile, never hardcoded).
 *
 * The honest bar for the privacy blur: a download only happens
 * when this endpoint says `verified`. A vision failure is reported
 * as `verified: false` with `code: 'verify_failed'` — never as a
 * pass, because "couldn't check" is not "hidden".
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
      imageBase64?: unknown
      mimeType?: unknown
      blurredNames?: unknown
    }
    const imageBase64 =
      typeof body.imageBase64 === 'string' ? body.imageBase64 : ''
    const mimeType =
      typeof body.mimeType === 'string' && body.mimeType
        ? body.mimeType
        : 'image/jpeg'
    const blurredNames = Array.isArray(body.blurredNames)
      ? body.blurredNames.filter(
          (n): n is string => typeof n === 'string' && n.trim() !== '',
        )
      : []
    if (!imageBase64) {
      return NextResponse.json(
        { error: 'imageBase64 is required.' },
        { status: 400 },
      )
    }
    const bytes = Buffer.from(imageBase64, 'base64')
    if (bytes.length === 0 || bytes.length > MAX_PAYMENT_IMAGE_BYTES) {
      return NextResponse.json(
        { error: 'The image is empty or too large to verify.' },
        { status: 400 },
      )
    }

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      console.error('[payments/blur-verify] loadAiConfig error:', err)
      throw new AiError(t('ai.storedKeyUndecryptable'), {
        code: 'key_decrypt_failed',
        status: 400,
      })
    })
    if (!config || !canUseGeminiVision(config)) {
      return NextResponse.json(
        {
          error:
            'Blur verification needs the Gemini AI config (vision is not available for this account).',
          code: 'vision_unavailable',
        },
        { status: 400 },
      )
    }

    let result
    try {
      result = await analyzePaymentScreenshotFromBytes({
        apiKey: config.apiKey,
        model: config.model,
        baseUrl: config.baseUrl,
        bytes,
        mimeType,
      })
    } catch (err) {
      // A failed re-read is NOT a pass — report it distinctly so the
      // caller withholds the download instead of claiming success.
      if (err instanceof AiError) {
        return NextResponse.json(
          {
            verified: false,
            numbersFound: [],
            code: 'verify_failed',
            error: err.message,
          },
          { status: 502 },
        )
      }
      throw err
    }

    const numbersFound = result.sender_number ? [result.sender_number] : []
    // The business name stays visible on purpose, so a name the
    // re-read finds is only a failure when it is one of the names
    // that was blurred (auto path) or, without that list (manual
    // path), any name other than the business name.
    const businessName = await getBusinessName(supabase, accountId).catch(
      () => null,
    )
    const namesFound: string[] = []
    if (result.sender_name) {
      const found = result.sender_name
      if (blurredNames.length > 0) {
        if (blurredNames.some((n) => namesMatch(found, n))) {
          namesFound.push(found)
        }
      } else if (!isBusinessName(found, businessName)) {
        namesFound.push(found)
      }
    }
    return NextResponse.json({
      verified: numbersFound.length === 0 && namesFound.length === 0,
      numbersFound,
      namesFound,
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
