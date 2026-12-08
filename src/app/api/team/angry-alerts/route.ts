import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  acknowledgeAngryAlert,
  createAngryAlert,
  isAngryAlert,
  listAngryAlerts,
  scoreAngryMessage,
  type AngryAlertStatus,
} from '@/lib/team/angry-alert'
import { isMissingTableError } from '@/lib/sales/db'

function isAlertStatus(value: string | null): value is AngryAlertStatus {
  return value === 'open' || value === 'acknowledged'
}

/**
 * GET /api/team/angry-alerts — list the account's angry-customer
 * alerts, newest first. Optional ?status=open|acknowledged and
 * ?conversation_id= filters. A missing table (Phase 5 migration
 * not applied) reads as an empty list, never a 500.
 *
 * POST /api/team/angry-alerts — score the latest customer message
 * of a conversation and store an alert when the heuristic score
 * reaches the threshold. Body: { conversation_id }.
 * Returns { alert, score } — alert is null when the score is below
 * the threshold (or the message is a payment confirmation, which
 * is never scored). Alert/badge only: never auto-replies,
 * auto-blocks, or changes AI state.
 *
 * PATCH /api/team/angry-alerts — acknowledge an alert.
 * Body: { alert_id }. Returns { alert } (null when not found or
 * already acknowledged).
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent')
    const params = new URL(request.url).searchParams
    const statusParam = params.get('status')
    const conversationId = params.get('conversation_id')
    if (statusParam !== null && !isAlertStatus(statusParam)) {
      return NextResponse.json(
        { error: 'status must be open or acknowledged' },
        { status: 400 },
      )
    }
    const alerts = await listAngryAlerts(supabase, accountId, {
      status: statusParam ?? undefined,
      conversationId: conversationId ?? undefined,
    })
    return NextResponse.json({ alerts })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent')
    const body = await request.json().catch(() => null)
    const conversationId =
      body && typeof body.conversation_id === 'string'
        ? body.conversation_id.trim()
        : ''
    if (!conversationId) {
      return NextResponse.json(
        { error: 'conversation_id is required' },
        { status: 400 },
      )
    }

    // RLS scopes the client to the caller's account, so a missing
    // row means "not yours / not found" either way.
    const { data: conversation, error: convErr } = await supabase
      .from('conversations')
      .select('id, contact_id')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr) {
      console.error('[team/angry-alerts] conversation lookup error:', convErr)
      return NextResponse.json(
        { error: 'failed to load conversation' },
        { status: 500 },
      )
    }
    if (!conversation) {
      return NextResponse.json(
        { error: 'conversation not found' },
        { status: 404 },
      )
    }

    // Recent customer messages, newest first — the latest is scored,
    // the rest feed the burst signal.
    const { data: recent, error: msgErr } = await supabase
      .from('messages')
      .select('id, content_text, created_at')
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'customer')
      .eq('content_type', 'text')
      .order('created_at', { ascending: false })
      .limit(10)
    if (msgErr) {
      console.error('[team/angry-alerts] messages lookup error:', msgErr)
      return NextResponse.json(
        { error: 'failed to load messages' },
        { status: 500 },
      )
    }
    const rows = (recent ?? []) as {
      id: string
      content_text: string | null
      created_at: string | null
    }[]
    if (rows.length === 0) {
      return NextResponse.json({
        alert: null,
        score: { score: 0, level: 'none', reasons: [], skippedAsPaymentConfirmation: false },
      })
    }
    const latest = rows[0]
    const score = scoreAngryMessage({
      message: { id: latest.id, text: latest.content_text, created_at: latest.created_at },
      recentCustomerMessages: [...rows].reverse().map((r) => ({
        id: r.id,
        text: r.content_text,
        created_at: r.created_at,
      })),
    })
    if (!isAngryAlert(score)) {
      return NextResponse.json({ alert: null, score })
    }
    const alert = await createAngryAlert(supabase, accountId, {
      contactId: (conversation as { contact_id: string | null }).contact_id,
      conversationId,
      messageId: latest.id,
      score,
    })
    return NextResponse.json({ alert, score }, { status: 201 })
  } catch (error) {
    if (isMissingTableError(error)) {
      return NextResponse.json(
        { error: 'angry alerts are not available yet' },
        { status: 500 },
      )
    }
    return toErrorResponse(error)
  }
}

export async function PATCH(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const body = await request.json().catch(() => null)
    const alertId =
      body && typeof body.alert_id === 'string' ? body.alert_id.trim() : ''
    if (!alertId) {
      return NextResponse.json({ error: 'alert_id is required' }, { status: 400 })
    }
    const alert = await acknowledgeAngryAlert(supabase, accountId, alertId, userId)
    return NextResponse.json({ alert })
  } catch (error) {
    return toErrorResponse(error)
  }
}
