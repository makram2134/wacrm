import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import {
  DEFAULT_CHAT_VOICE_MODE,
  isChatVoiceMode,
  loadChatVoiceMode,
  saveChatVoiceMode,
  type ChatVoiceMode,
} from '@/lib/ai/voice-mode'

/**
 * GET /api/ai/voice-mode/[conversationId] — this chat's AI voice
 * reply mode (default `automatic`: follow the customer's message
 * type). POST — set it (male / female / random / text_only /
 * voice_only / automatic).
 *
 * The conversation must belong to the caller's account; anything
 * else is a 404. A missing table (the batch fragment not applied
 * yet) reads as the default on GET and an honest 503 on POST —
 * never a silent no-op.
 */

type Params = { params: Promise<{ conversationId: string }> }

async function assertConversationInAccount(
  supabase: Awaited<ReturnType<typeof requireRole>>['supabase'],
  accountId: string,
  conversationId: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from('conversations')
    .select('id')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .maybeSingle()
  return !error && !!data
}

export async function GET(_request: Request, { params }: Params) {
  try {
    const { supabase, accountId } = await requireRole('agent')
    const { conversationId } = await params
    if (!(await assertConversationInAccount(supabase, accountId, conversationId))) {
      return NextResponse.json({ error: 'conversation not found' }, { status: 404 })
    }
    const mode = await loadChatVoiceMode(supabase, conversationId)
    return NextResponse.json({ mode, default_mode: DEFAULT_CHAT_VOICE_MODE })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const limit = checkRateLimit(`ai-voice-mode:${userId}`, RATE_LIMITS.send)
    if (!limit.success) return rateLimitResponse(limit)

    const { conversationId } = await params
    if (!(await assertConversationInAccount(supabase, accountId, conversationId))) {
      return NextResponse.json({ error: 'conversation not found' }, { status: 404 })
    }
    const body = await request.json().catch(() => null)
    const mode = body?.mode as ChatVoiceMode | undefined
    if (!isChatVoiceMode(mode)) {
      return NextResponse.json(
        { error: 'mode must be male, female, random, text_only, voice_only, or automatic' },
        { status: 400 },
      )
    }
    const saved = await saveChatVoiceMode(supabase, accountId, conversationId, mode)
    if (!saved) {
      return NextResponse.json(
        { error: 'Voice-mode settings are not installed yet — ask your admin to apply the batch migration.' },
        { status: 503 },
      )
    }
    return NextResponse.json({ mode })
  } catch (error) {
    return toErrorResponse(error)
  }
}
