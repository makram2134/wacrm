import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  createNote,
  isAccountMember,
  isConversationInAccount,
  listNotes,
  listUnreadMentions,
  markMentionsRead,
  validateNoteInput,
} from '@/lib/team/notes';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/team/notes — two reads on one route:
 *   ?conversation_id=<id>  → { notes } for that chat, oldest first.
 *   ?mentions=unread       → { mentions, unread_count } for the caller.
 *
 * POST /api/team/notes — create a private note on a chat (agent+).
 * Body: { conversation_id, body, mentioned_user_ids?: string[] }.
 * Mention targets must be account members. Notes are never visible
 * to the customer and no email is ever sent for a mention — the
 * mention is an in-app row the teammate sees as a badge.
 *
 * PATCH /api/team/notes — mark the caller's mentions read.
 * Body: { mention_ids?: string[] } (omitted = mark all read).
 * Returns { marked }.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const params = new URL(request.url).searchParams;

    if (params.get('mentions') === 'unread') {
      const mentions = await listUnreadMentions(supabase, accountId, userId);
      return NextResponse.json({
        mentions,
        unread_count: mentions.length,
      });
    }

    const conversationId = params.get('conversation_id');
    if (!conversationId) {
      return NextResponse.json(
        { error: 'conversation_id is required' },
        { status: 400 }
      );
    }

    const notes = await listNotes(supabase, accountId, conversationId);
    return NextResponse.json({ notes });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    const validated = validateNoteInput(body);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 }
      );
    }

    if (
      !(await isConversationInAccount(
        supabase,
        accountId,
        validated.note.conversation_id
      ))
    ) {
      return NextResponse.json(
        { error: 'conversation not found' },
        { status: 404 }
      );
    }

    for (const mentionedId of validated.note.mentioned_user_ids ?? []) {
      if (!(await isAccountMember(supabase, accountId, mentionedId))) {
        return NextResponse.json(
          { error: 'mentioned user is not a member of this account' },
          { status: 400 }
        );
      }
    }

    const note = await createNote(
      supabase,
      accountId,
      userId,
      validated.note
    );
    return NextResponse.json({ note }, { status: 201 });
  } catch (error) {
    if (isMissingTableError(error)) {
      return NextResponse.json(
        { error: 'internal notes are not available yet' },
        { status: 500 }
      );
    }
    return toErrorResponse(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    const mentionIds =
      body !== null &&
      typeof body === 'object' &&
      Array.isArray(
        (body as Record<string, unknown>).mention_ids
      )
        ? ((body as Record<string, unknown>).mention_ids as unknown[]).filter(
            (id): id is string => typeof id === 'string'
          )
        : undefined;

    const marked = await markMentionsRead(
      supabase,
      accountId,
      userId,
      mentionIds
    );
    return NextResponse.json({ marked });
  } catch (error) {
    if (isMissingTableError(error)) {
      return NextResponse.json(
        { error: 'internal notes are not available yet' },
        { status: 500 }
      );
    }
    return toErrorResponse(error);
  }
}
