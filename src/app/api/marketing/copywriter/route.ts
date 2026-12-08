import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { loadAiConfig } from '@/lib/ai/config'
import { generateBroadcastVersions } from '@/lib/marketing/copywriter'
import { AiError } from '@/lib/ai/types'

/**
 * POST /api/marketing/copywriter — agent writes offer text, the AI
 * returns 5 short WhatsApp offer variants.
 *
 * Body: { offerText }
 * Returns: { versions: string[] }
 * 503 when the AI is not configured/disabled — never fake variants.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent')

    const body = await request.json().catch(() => null)
    const offerText =
      body && typeof body.offerText === 'string' ? body.offerText.trim() : ''
    if (!offerText) {
      return NextResponse.json(
        { error: 'offerText is required' },
        { status: 400 },
      )
    }

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      console.error('[marketing/copywriter] loadAiConfig error:', err)
      throw new AiError('The stored AI key could not be decrypted', {
        code: 'key_decrypt_failed',
        status: 400,
      })
    })
    if (!config) {
      return NextResponse.json(
        {
          error:
            'AI is not configured for this account. Set up the AI assistant in Settings first.',
          code: 'ai_not_configured',
        },
        { status: 503 },
      )
    }

    const versions = await generateBroadcastVersions(config, offerText)
    return NextResponse.json({ versions })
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
