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

const t = getT('Api')

/**
 * POST /api/payments/blur-verify  (agent+)
 *
 * Body: { imageBase64, mimeType } — the blurred image bytes, as
 * produced by the browser. Re-reads them with payment vision and
 * reports whether any phone number is still readable:
 *
 *   { verified: true, numbersFound: [] }        — safe to share
 *   { verified: false, numbersFound: ["03…"] }  — do NOT share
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
    }
    const imageBase64 =
      typeof body.imageBase64 === 'string' ? body.imageBase64 : ''
    const mimeType =
      typeof body.mimeType === 'string' && body.mimeType
        ? body.mimeType
        : 'image/jpeg'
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
    return NextResponse.json({
      verified: numbersFound.length === 0,
      numbersFound,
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
