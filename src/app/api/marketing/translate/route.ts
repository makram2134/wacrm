import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { loadAiConfig } from '@/lib/ai/config'
import { translateBroadcast } from '@/lib/marketing/translate'
import { AiError } from '@/lib/ai/types'

/**
 * POST /api/marketing/translate — translate an offer into Urdu
 * script + Roman Urdu.
 *
 * Body: { text }
 * Returns: { ur, urRoman }
 * 503 when the AI is not configured/disabled — translations are
 * never faked or guessed.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent')

    const body = await request.json().catch(() => null)
    const text = body && typeof body.text === 'string' ? body.text.trim() : ''
    if (!text) {
      return NextResponse.json({ error: 'text is required' }, { status: 400 })
    }

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      console.error('[marketing/translate] loadAiConfig error:', err)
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

    const { ur, urRoman } = await translateBroadcast(config, text)
    return NextResponse.json({ ur, urRoman })
  } catch (err) {
    if (err instanceof AiError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      )
    }
    if (err instanceof Error && err.message.startsWith('AI translation failed')) {
      return NextResponse.json({ error: err.message }, { status: 502 })
    }
    return toErrorResponse(err)
  }
}
