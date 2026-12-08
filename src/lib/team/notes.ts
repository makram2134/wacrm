/**
 * Internal notes + @mentions (Phase 5, feature 1).
 *
 * Private notes on a chat, visible only to the account's team —
 * never to the customer, and never sent anywhere. @mentioning a
 * teammate creates an in-app mention row (internal_note_mentions)
 * the teammate sees as an unread badge; there is no email, no SMTP
 * and no Resend anywhere in this feature, by the same rule as the
 * team inbox (no mail provider is wired).
 *
 * Notes live in `internal_notes`; mentions are a separate table so
 * marking a mention read never touches the note itself. Mention
 * targets are passed in as user ids (the composer resolves names
 * to ids through the members list) and are validated as account
 * members server-side before anything is written.
 *
 * Missing-table behaviour: the tables land with the Phase 5
 * migration. A missing table reads as an empty list, never a 500 —
 * the same graceful-degradation pattern as the support tickets.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingTableError } from '@/lib/sales/db';
import { fetchAllPages } from '@/lib/supabase/paged-query';

export interface InternalNote {
  id: string;
  account_id: string;
  conversation_id: string;
  author_user_id: string;
  body: string;
  created_at: string;
  updated_at: string;
  /** User ids @mentioned in this note. */
  mentioned_user_ids?: string[];
}

export interface NoteMention {
  id: string;
  account_id: string;
  note_id: string;
  mentioned_user_id: string;
  read_at: string | null;
  created_at: string;
  /** Embedded by listUnreadMentions. */
  note?: {
    id: string;
    conversation_id: string;
    author_user_id: string;
    body: string;
    created_at: string;
  } | null;
}

export interface NewNoteInput {
  conversation_id: string;
  body: string;
  /** Teammate user ids @mentioned in the note. */
  mentioned_user_ids?: string[];
}

export type ValidateNoteInputResult =
  | { ok: true; note: NewNoteInput }
  | { ok: false; errors: string[] };

export const MAX_NOTE_BODY_LENGTH = 2000;
export const MAX_MENTIONS_PER_NOTE = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Pure validation for a note-create payload. Accepts unknown JSON
 * (what the API route parsed) and returns the typed input or the
 * list of problems. Mention ids are deduped here; membership is
 * checked against `profiles` by the route, not here.
 */
export function validateNoteInput(body: unknown): ValidateNoteInputResult {
  if (!isRecord(body)) {
    return { ok: false, errors: ['note must be a JSON object'] };
  }

  const errors: string[] = [];

  const conversationId =
    typeof body.conversation_id === 'string'
      ? body.conversation_id.trim()
      : '';
  if (!conversationId) errors.push('conversation_id is required');

  const noteBody = typeof body.body === 'string' ? body.body.trim() : '';
  if (!noteBody) errors.push('body is required');
  if (noteBody.length > MAX_NOTE_BODY_LENGTH) {
    errors.push(`body must be at most ${MAX_NOTE_BODY_LENGTH} characters`);
  }

  let mentionedUserIds: string[] = [];
  if (body.mentioned_user_ids !== undefined) {
    if (!Array.isArray(body.mentioned_user_ids)) {
      errors.push('mentioned_user_ids must be an array');
    } else {
      const ids = body.mentioned_user_ids.filter(
        (id): id is string => typeof id === 'string' && id.trim() !== ''
      );
      if (ids.length !== body.mentioned_user_ids.length) {
        errors.push('mentioned_user_ids must contain only user ids');
      }
      mentionedUserIds = [...new Set(ids)];
      if (mentionedUserIds.length > MAX_MENTIONS_PER_NOTE) {
        errors.push(
          `at most ${MAX_MENTIONS_PER_NOTE} teammates can be mentioned per note`
        );
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    note: {
      conversation_id: conversationId,
      body: noteBody,
      mentioned_user_ids: mentionedUserIds,
    },
  };
}

/**
 * Whether `userId` is a member of `accountId`. The single shared
 * check for the team routes (notes, transfer, handover): a mention
 * target, a transfer target or a handover recipient that is not a
 * member 400s instead of silently pointing at nobody.
 */
export async function isAccountMember(
  db: SupabaseClient,
  accountId: string,
  userId: string
): Promise<boolean> {
  const { data, error } = await db
    .from('profiles')
    .select('user_id')
    .eq('user_id', userId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  return data !== null;
}

/**
 * Whether the conversation belongs to this account. Notes are
 * scoped to a conversation, and the conversation is the proof the
 * caller may see that chat — a missing row means "not yours / not
 * found" either way.
 */
export async function isConversationInAccount(
  db: SupabaseClient,
  accountId: string,
  conversationId: string
): Promise<boolean> {
  const { data, error } = await db
    .from('conversations')
    .select('id')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  return data !== null;
}

const NOTE_SELECT = 'id, account_id, conversation_id, author_user_id, body, created_at, updated_at';

/**
 * List the account's notes on one conversation, oldest first (the
 * panel reads like the thread it annotates). A missing table reads
 * as an empty list, never a throw.
 */
export async function listNotes(
  db: SupabaseClient,
  accountId: string,
  conversationId: string
): Promise<InternalNote[]> {
  try {
    const rows = await fetchAllPages<InternalNote>((from, to) =>
      db
        .from('internal_notes')
        .select(NOTE_SELECT)
        .eq('account_id', accountId)
        .eq('conversation_id', conversationId)
        .order('created_at', { ascending: true })
        .range(from, to)
    );
    return rows;
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

/**
 * Create a note and its @mention rows. The note insert and the
 * mention inserts are separate statements (no cross-table
 * transaction helper exists in this codebase); if the mention
 * insert fails the note still stands and the error surfaces — the
 * note is the record, mentions are only the notification.
 */
export async function createNote(
  db: SupabaseClient,
  accountId: string,
  authorUserId: string,
  input: NewNoteInput
): Promise<InternalNote> {
  const { data, error } = await db
    .from('internal_notes')
    .insert({
      account_id: accountId,
      conversation_id: input.conversation_id,
      author_user_id: authorUserId,
      body: input.body,
    })
    .select(NOTE_SELECT)
    .single();
  if (error) throw error;
  const note = data as InternalNote;

  const mentioned = input.mentioned_user_ids ?? [];
  if (mentioned.length > 0) {
    const { error: mentionError } = await db
      .from('internal_note_mentions')
      .insert(
        mentioned.map((mentionedUserId) => ({
          account_id: accountId,
          note_id: note.id,
          mentioned_user_id: mentionedUserId,
        }))
      );
    if (mentionError) throw mentionError;
  }

  return { ...note, mentioned_user_ids: mentioned };
}

/**
 * The caller's unread @mentions, newest first, with the note
 * embedded so the badge / list can show what was said and link to
 * the chat. A missing table reads as an empty list.
 *
 * The note is fetched in a second query and attached in code
 * rather than via a PostgREST embed: the embed types the
 * many-to-one relation as an array, which does not match the
 * single-note shape, and the two-query form keeps the types
 * honest.
 */
export async function listUnreadMentions(
  db: SupabaseClient,
  accountId: string,
  userId: string
): Promise<NoteMention[]> {
  try {
    const mentions = await fetchAllPages<NoteMention>((from, to) =>
      db
        .from('internal_note_mentions')
        .select(
          'id, account_id, note_id, mentioned_user_id, read_at, created_at'
        )
        .eq('account_id', accountId)
        .eq('mentioned_user_id', userId)
        .is('read_at', null)
        .order('created_at', { ascending: false })
        .range(from, to)
    );
    if (mentions.length === 0) return [];
    const { data, error } = await db
      .from('internal_notes')
      .select('id, conversation_id, author_user_id, body, created_at')
      .in(
        'id',
        [...new Set(mentions.map((mention) => mention.note_id))]
      );
    if (error) throw error;
    const byId = new Map(
      ((data ?? []) as NonNullable<NoteMention['note']>[]).map((note) => [
        note.id,
        note,
      ])
    );
    return mentions.map((mention) => ({
      ...mention,
      note: byId.get(mention.note_id) ?? null,
    }));
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

/**
 * Mark the caller's mentions read. With no ids, marks all of the
 * caller's unread mentions read; with ids, only those (and only
 * the caller's own rows — another teammate's mentions are never
 * touched). Returns how many rows were marked.
 */
export async function markMentionsRead(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  mentionIds?: string[]
): Promise<number> {
  let query = db
    .from('internal_note_mentions')
    .update({ read_at: new Date().toISOString() })
    .eq('account_id', accountId)
    .eq('mentioned_user_id', userId)
    .is('read_at', null);
  if (mentionIds !== undefined && mentionIds.length > 0) {
    query = query.in('id', mentionIds);
  }
  const { data, error } = await query.select('id');
  if (error) throw error;
  return (data ?? []).length;
}
