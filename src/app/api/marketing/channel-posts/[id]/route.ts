import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  deleteChannelPost,
  updateChannelPost,
} from '@/lib/marketing/channel-posts'
import { isMissingTableError } from '@/lib/sales/db'

/**
 * PUT /api/marketing/channel-posts/[id] — update a draft's
 * title/body/link/status (admin only). Marking `posted` stamps
 * `posted_at`; the agent posts on the Channel by hand first —
 * there is no Channel posting API.
 *
 * DELETE /api/marketing/channel-posts/[id] — delete a draft (admin).
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('admin')
    const { id } = await params

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'body must be a JSON object' },
        { status: 400 },
      )
    }

    const post = await updateChannelPost(supabase, accountId, id, {
      title: typeof body.title === 'string' ? body.title : undefined,
      body_text:
        typeof body.body_text === 'string' ? body.body_text : undefined,
      link_url:
        body.link_url === null
          ? null
          : typeof body.link_url === 'string'
            ? body.link_url
            : undefined,
      status: typeof body.status === 'string' ? (body.status as never) : undefined,
    })
    return NextResponse.json({ post })
  } catch (err) {
    if (err instanceof Error) {
      if (
        err.message.includes('must be') ||
        err.message.includes('must not be')
      ) {
        return NextResponse.json({ error: err.message }, { status: 400 })
      }
    }
    if (isMissingTableError(err)) {
      return NextResponse.json(
        { error: 'channel posts are not available yet' },
        { status: 500 },
      )
    }
    return toErrorResponse(err)
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('admin')
    const { id } = await params
    await deleteChannelPost(supabase, accountId, id)
    return NextResponse.json({ deleted: true })
  } catch (err) {
    if (isMissingTableError(err)) {
      return NextResponse.json(
        { error: 'channel posts are not available yet' },
        { status: 500 },
      )
    }
    return toErrorResponse(err)
  }
}
