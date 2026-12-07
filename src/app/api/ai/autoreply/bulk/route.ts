import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse, UnauthorizedError } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'
import {
  aiAutoreplyOffUpdate,
  aiAutoreplyOnUpdate,
  BULK_AI_CHATS_MAX_ROWS,
  startOfTodayKarachi,
} from '@/lib/ai/autoreply-transitions'
import { listPinnedAiChats } from '@/lib/ai/ai-chats'

const t = getT('Api')

export type BulkAiAction =
  | 'off-selected'
  | 'off-all'
  | 'on-all'
  | 'on-today'

const BULK_ACTIONS: BulkAiAction[] = [
  'off-selected',
  'off-all',
  'on-all',
  'on-today',
]

/**
 * GET /api/ai/autoreply/bulk  (agent+)
 *
 * The AI Chats manager list: every conversation with AI pinned ON
 * (`ai_autoreply_override = true`) in the caller's account, most
 * recently active first. See `src/lib/ai/ai-chats.ts`.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent')
    const chats = await listPinnedAiChats(
      supabase as unknown as Parameters<
        typeof listPinnedAiChats
      >[0],
      accountId,
    )
    return NextResponse.json({ chats, total: chats.length })
  } catch (err) {
    if (!(err instanceof UnauthorizedError)) {
      console.error('[ai/autoreply/bulk GET] error:', err)
    }
    return toErrorResponse(err)
  }
}

/**
 * POST /api/ai/autoreply/bulk  (agent+)
 *
 * One server-side call for the AI Chats manager bulk actions — the
 * browser never fans out one request per row. Every action applies
 * exactly the same field writes as the single-chat endpoint
 * POST /api/ai/autoreply/[conversationId] (see
 * `src/lib/ai/autoreply-transitions.ts`), through the same RLS-scoped
 * client and account filter, so a bulk flip can never drift from
 * flipping the switch by hand.
 *
 * Body: { action, conversation_ids?: string[] }
 *   - off-selected: turn AI OFF for the given ids (no reassignment —
 *     the same writes as paused:true without assign_to_me).
 *   - off-all:      turn AI OFF for every pinned-on chat.
 *   - on-all:       turn AI ON for every conversation in the account.
 *   - on-today:     turn AI ON for conversations that received an
 *                   inbound message today — the current calendar day
 *                   in Asia/Karachi (the account's operating
 *                   timezone), i.e. last_inbound_at >= midnight PKT.
 *
 * "All" selections are capped at BULK_AI_CHATS_MAX_ROWS (500) rows,
 * most recently active first; the response reports `capped: true`
 * when the cap bit so the UI can say so.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    const limit = checkRateLimit(`ai-bulk:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: t('common.invalidRequestBody') },
        { status: 400 },
      )
    }
    const action = body.action as BulkAiAction
    if (!BULK_ACTIONS.includes(action)) {
      return NextResponse.json(
        { error: t('common.invalidRequestBody') },
        { status: 400 },
      )
    }

    let ids: string[] = []
    let capped = false

    if (action === 'off-selected') {
      const raw = body.conversation_ids
      if (
        !Array.isArray(raw) ||
        raw.length === 0 ||
        raw.length > BULK_AI_CHATS_MAX_ROWS ||
        !raw.every((id) => typeof id === 'string' && id.length > 0)
      ) {
        return NextResponse.json(
          { error: t('common.invalidRequestBody') },
          { status: 400 },
        )
      }
      ids = [...new Set(raw as string[])]
    } else {
      // Resolve the target set server-side from the account's own rows.
      let query = supabase
        .from('conversations')
        .select('id')
        .eq('account_id', accountId)
      if (action === 'off-all') {
        query = query.eq('ai_autoreply_override', true)
      } else if (action === 'on-today') {
        query = query.gte(
          'last_inbound_at',
          startOfTodayKarachi().toISOString(),
        )
      }
      const { data, error } = await query
        .order('last_message_at', { ascending: false })
        .limit(BULK_AI_CHATS_MAX_ROWS + 1)
      if (error) {
        console.error('[ai/autoreply/bulk] id lookup error:', error)
        return NextResponse.json(
          { error: t('ai.updateConversationFailed') },
          { status: 500 },
        )
      }
      const rows = (data ?? []) as { id: string }[]
      capped = rows.length > BULK_AI_CHATS_MAX_ROWS
      ids = rows.slice(0, BULK_AI_CHATS_MAX_ROWS).map((r) => r.id)
    }

    if (ids.length === 0) {
      return NextResponse.json({
        success: true,
        action,
        updated: 0,
        capped,
      })
    }

    const turningOn = action === 'on-all' || action === 'on-today'
    const update = turningOn
      ? aiAutoreplyOnUpdate()
      : aiAutoreplyOffUpdate(userId, false)

    const { data: updatedRows, error: upErr } = await supabase
      .from('conversations')
      .update(update)
      .eq('account_id', accountId)
      .in('id', ids)
      .select('id')
    if (upErr) {
      console.error('[ai/autoreply/bulk] update error:', upErr)
      return NextResponse.json(
        { error: t('ai.updateConversationFailed') },
        { status: 500 },
      )
    }

    return NextResponse.json({
      success: true,
      action,
      updated: (updatedRows ?? []).length,
      capped,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
