import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { createFollowUpsDb } from '@/lib/follow-ups/supabase-adapter'

type Params = { params: Promise<{ id: string }> }

/**
 * POST /api/follow-ups/[id]/cancel  (agent+)
 *
 * Cancel a pending or queued follow-up. Sent / skipped rows are
 * final and cannot be cancelled.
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
    if (row.status !== 'pending' && row.status !== 'queued') {
      return NextResponse.json(
        { error: `Only a pending or queued follow-up can be cancelled (current status: ${row.status})` },
        { status: 400 },
      )
    }
    await db.updateFollowUp(row.id, { status: 'cancelled' })
    return NextResponse.json({ ok: true, id: row.id, status: 'cancelled' })
  } catch (err) {
    return toErrorResponse(err)
  }
}
