import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  createChannelPost,
  listChannelPosts,
} from '@/lib/marketing/channel-posts'
import { isMissingTableError } from '@/lib/sales/db'

/**
 * GET /api/marketing/channel-posts — the account's Channel post
 * drafts, newest first. A missing `channel_posts` table (migration
 * 076 not applied yet) reads as an empty list, never a 500.
 *
 * POST /api/marketing/channel-posts — create a draft (admin only).
 * Body: { title?, body_text, link_url? }
 *
 * HONEST LIMIT: Meta offers no Channel posting API. These rows are
 * drafts + a manual record — the agent posts by hand on the Channel
 * and marks the row posted. Nothing here auto-posts.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent')
    const posts = await listChannelPosts(supabase, accountId)
    return NextResponse.json({ posts })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin')

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'body must be a JSON object' },
        { status: 400 },
      )
    }

    const post = await createChannelPost(supabase, accountId, {
      title: typeof body.title === 'string' ? body.title : undefined,
      body_text: typeof body.body_text === 'string' ? body.body_text : '',
      link_url: typeof body.link_url === 'string' ? body.link_url : undefined,
    })
    return NextResponse.json({ post }, { status: 201 })
  } catch (err) {
    if (err instanceof Error && !isMissingTableError(err)) {
      // Validation errors from the lib are plain Errors — surface
      // them as 400s; anything else goes through the shared handler.
      if (
        err.message.includes('is required') ||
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
