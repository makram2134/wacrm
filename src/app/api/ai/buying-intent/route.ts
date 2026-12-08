import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { getStorePrices } from '@/lib/store-prices'
import {
  getBuyingIntentForConversation,
  isUuid,
} from '@/lib/ai/buying-intent-service'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * GET /api/ai/buying-intent?conversation_id=<uuid>  (agent+)
 *
 * Returns: { intent, serviceName, confidence, messageId } for the
 * conversation's latest customer message — the inbox badge signal
 * (Phase 1 — AI Sales Engine). Read-only, never sends anything.
 *
 * Missing conversation → 404. A conversation with no customer text
 * yet, or a messages lookup that fails (missing table/column), is
 * "no intent" — never a 500.
 */
export async function GET(request: Request) {
  try {
    const { supabase } = await requireRole('agent')

    const conversationId = new URL(request.url).searchParams.get('conversation_id') ?? ''
    if (!conversationId) {
      return NextResponse.json(
        { error: t('ai.conversationIdRequired') },
        { status: 400 },
      )
    }
    if (!isUuid(conversationId)) {
      return NextResponse.json(
        { error: t('common.conversationNotFound') },
        { status: 404 },
      )
    }

    // RLS scopes the SSR client to the caller's account, so a missing
    // row means "not yours / not found" either way. A lookup error is
    // treated the same — the badge just doesn't show.
    const { data: conversation, error: convErr } = await supabase
      .from('conversations')
      .select('id')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conversation) {
      return NextResponse.json(
        { error: t('common.conversationNotFound') },
        { status: 404 },
      )
    }

    const entries = await getStorePrices()
    const result = await getBuyingIntentForConversation(
      supabase,
      conversationId,
      entries,
    )
    return NextResponse.json(result)
  } catch (err) {
    return toErrorResponse(err)
  }
}
