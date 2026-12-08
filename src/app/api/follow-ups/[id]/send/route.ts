import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { engineSendText } from '@/lib/flows/meta-send'
import { createFollowUpsDb } from '@/lib/follow-ups/supabase-adapter'
import { buildReminderText, isWithinWindow } from '@/lib/follow-ups/eligibility'

type Params = { params: Promise<{ id: string }> }

/**
 * POST /api/follow-ups/[id]/send  (agent+)
 *
 * Manually send a queued follow-up NOW. Only allowed while the 24h
 * customer-service window is currently open — outside it the route
 * returns 400 with a clear error instead of sending free-form text
 * Meta would reject (and wacrm must never send outside the window).
 * Only `queued` rows can be sent this way; a pending row is still
 * owned by the cron, a sent/skipped/cancelled row is final.
 */
export async function POST(_request: Request, { params }: Params) {
  try {
    const { accountId } = await requireRole('agent')
    const { id } = await params
    const db = createFollowUpsDb()
    const row = await db.getFollowUp(id)
    if (!row || row.account_id !== accountId) {
      return NextResponse.json({ error: 'Follow-up not found' }, { status: 404 })
    }
    if (row.status !== 'queued') {
      return NextResponse.json(
        { error: `Only a queued follow-up can be sent now (current status: ${row.status})` },
        { status: 400 },
      )
    }
    const lastInboundAt = await db.getLatestInboundAt(row.conversation_id)
    if (!isWithinWindow(lastInboundAt)) {
      return NextResponse.json(
        {
          error:
            'The 24-hour customer-service window has closed for this conversation, so this reminder cannot be sent as free-form text. It stays queued until the customer messages again or a follow-up template is approved.',
        },
        { status: 400 },
      )
    }
    const ownerUserId = (await db.getAccountOwnerUserId(row.account_id)) ?? ''
    await engineSendText({
      accountId: row.account_id,
      userId: ownerUserId,
      conversationId: row.conversation_id,
      contactId: row.contact_id,
      // Sales / smart-sequence rows carry their prepared text; plain
      // price-question rows fall back to the standard reminder.
      text: row.message_text ?? buildReminderText(row.service_name),
    })
    await db.updateFollowUp(row.id, { status: 'sent', sent_at: new Date().toISOString() })
    return NextResponse.json({ ok: true, id: row.id, status: 'sent' })
  } catch (err) {
    return toErrorResponse(err)
  }
}
