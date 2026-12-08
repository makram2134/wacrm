import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  createNote,
  isAccountMember,
  isConversationInAccount,
  listNotes,
  listUnreadMentions,
  markMentionsRead,
  validateNoteInput,
} from './notes';

type Row = Record<string, unknown>;

/**
 * Minimal in-memory PostgREST stand-in: supports the
 * select/eq/in/is/order/limit/range chain the notes module drives,
 * plus insert/update with select().single() and maybeSingle().
 * `then` resolves `{ data, error }` like the real client.
 * Missing tables error as 42P01.
 */
function createFakeDb(
  tables: Record<string, Row[]>,
  missingTables: Set<string> = new Set()
): SupabaseClient {
  let seq = 0;
  const db = {
    from(table: string) {
      const filters: ((row: Row) => boolean)[] = [];
      let orderBy: string | null = null;
      let orderAsc = true;
      let limitN: number | null = null;
      let window: [number, number] | null = null;
      let pendingInsert: Row[] | null = null;
      let pendingUpdate: Row | null = null;

      function run(): {
        data: Row[] | null;
        error: { message: string; code?: string } | null;
      } {
        if (missingTables.has(table)) {
          return {
            data: null,
            error: {
              message: `relation "public.${table}" does not exist`,
              code: '42P01',
            },
          };
        }
        let rows = (tables[table] ?? []).filter((row) =>
          filters.every((fn) => fn(row))
        );
        if (orderBy) {
          rows = [...rows].sort((a, b) => {
            const av = a[orderBy as string];
            const bv = b[orderBy as string];
            if (av === bv) return 0;
            if (av === null || av === undefined) return 1;
            if (bv === null || bv === undefined) return -1;
            return (orderAsc ? 1 : -1) * String(av).localeCompare(String(bv));
          });
        }
        if (window) rows = rows.slice(window[0], window[1] + 1);
        if (limitN !== null) rows = rows.slice(0, limitN);
        return { data: rows, error: null };
      }

      function applyWrite(): Row[] {
        if (pendingInsert) {
          const inserted = pendingInsert.map((row) => {
            const full: Row = {
              id: `gen-${++seq}`,
              created_at: '2026-12-08T12:00:00.000Z',
              updated_at: '2026-12-08T12:00:00.000Z',
              ...row,
            };
            (tables[table] ??= []).push(full);
            return full;
          });
          pendingInsert = null;
          return inserted;
        }
        if (pendingUpdate) {
          const rows = (tables[table] ?? []).filter((row) =>
            filters.every((fn) => fn(row))
          );
          for (const row of rows) Object.assign(row, pendingUpdate);
          pendingUpdate = null;
          return rows;
        }
        return run().data ?? [];
      }

      const builder = {
        select() {
          return builder;
        },
        eq(col: string, value: unknown) {
          filters.push((row) => row[col] === value);
          return builder;
        },
        in(col: string, values: unknown[]) {
          filters.push((row) => values.includes(row[col]));
          return builder;
        },
        is(col: string, value: unknown) {
          filters.push((row) =>
            value === null ? row[col] == null : row[col] === value
          );
          return builder;
        },
        order(col: string, opts: { ascending: boolean }) {
          orderBy = col;
          orderAsc = opts.ascending;
          return builder;
        },
        limit(n: number) {
          limitN = n;
          return builder;
        },
        range(from: number, to: number) {
          window = [from, to];
          return builder;
        },
        insert(rows: Row | Row[]) {
          pendingInsert = Array.isArray(rows) ? rows : [rows];
          return builder;
        },
        update(patch: Row) {
          pendingUpdate = patch;
          return builder;
        },
        async single() {
          const data = applyWrite();
          if (data.length === 0) {
            return {
              data: null,
              error: { message: 'No rows found', code: 'PGRST116' },
            };
          }
          return { data: data[0], error: null };
        },
        async maybeSingle() {
          const { data, error } = run();
          if (error) return { data: null, error };
          if ((data ?? []).length > 1) {
            return {
              data: null,
              error: { message: 'Multiple rows', code: 'PGRST116' },
            };
          }
          return { data: data?.[0] ?? null, error: null };
        },
        then(
          resolve: (value: {
            data: Row[] | null;
            error: { message: string; code?: string } | null;
          }) => void,
          reject: (reason: unknown) => void
        ) {
          try {
            resolve({ data: applyWrite(), error: null });
          } catch (err) {
            reject(err);
          }
        },
      };
      return builder;
    },
  };
  return db as unknown as SupabaseClient;
}

const ACCOUNT = 'acct-1';
const CONV = 'conv-1';
const AUTHOR = 'user-author';
const TEAMMATE = 'user-teammate';
const OUTSIDER = 'user-outsider';

function seedTables(): Record<string, Row[]> {
  return {
    profiles: [
      { user_id: AUTHOR, account_id: ACCOUNT },
      { user_id: TEAMMATE, account_id: ACCOUNT },
      { user_id: OUTSIDER, account_id: 'acct-2' },
    ],
    conversations: [{ id: CONV, account_id: ACCOUNT }],
    internal_notes: [
      {
        id: 'note-1',
        account_id: ACCOUNT,
        conversation_id: CONV,
        author_user_id: AUTHOR,
        body: 'First note',
        created_at: '2026-12-08T10:00:00.000Z',
        updated_at: '2026-12-08T10:00:00.000Z',
      },
      {
        id: 'note-2',
        account_id: ACCOUNT,
        conversation_id: CONV,
        author_user_id: AUTHOR,
        body: 'Second note',
        created_at: '2026-12-08T11:00:00.000Z',
        updated_at: '2026-12-08T11:00:00.000Z',
      },
    ],
    internal_note_mentions: [
      {
        id: 'men-1',
        account_id: ACCOUNT,
        note_id: 'note-1',
        mentioned_user_id: TEAMMATE,
        read_at: null,
        created_at: '2026-12-08T10:00:00.000Z',
      },
      {
        id: 'men-2',
        account_id: ACCOUNT,
        note_id: 'note-2',
        mentioned_user_id: TEAMMATE,
        read_at: '2026-12-08T11:30:00.000Z',
        created_at: '2026-12-08T11:00:00.000Z',
      },
      {
        id: 'men-3',
        account_id: ACCOUNT,
        note_id: 'note-2',
        mentioned_user_id: AUTHOR,
        read_at: null,
        created_at: '2026-12-08T11:00:00.000Z',
      },
    ],
  };
}

describe('validateNoteInput', () => {
  it('accepts a minimal note', () => {
    const result = validateNoteInput({
      conversation_id: CONV,
      body: '  Customer asked for a callback  ',
    });
    expect(result).toEqual({
      ok: true,
      note: {
        conversation_id: CONV,
        body: 'Customer asked for a callback',
        mentioned_user_ids: [],
      },
    });
  });

  it('dedupes mentioned user ids', () => {
    const result = validateNoteInput({
      conversation_id: CONV,
      body: 'see this @Sam',
      mentioned_user_ids: [TEAMMATE, TEAMMATE, AUTHOR],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.note.mentioned_user_ids).toEqual([TEAMMATE, AUTHOR]);
    }
  });

  it('rejects a missing body and conversation', () => {
    const result = validateNoteInput({ body: '   ' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain('conversation_id is required');
      expect(result.errors).toContain('body is required');
    }
  });

  it('rejects an over-long body and a non-array mentions list', () => {
    const result = validateNoteInput({
      conversation_id: CONV,
      body: 'x'.repeat(2001),
      mentioned_user_ids: 'not-an-array',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain('body must be at most 2000 characters');
      expect(result.errors).toContain('mentioned_user_ids must be an array');
    }
  });

  it('rejects more than 10 mentions', () => {
    const result = validateNoteInput({
      conversation_id: CONV,
      body: 'hi',
      mentioned_user_ids: Array.from({ length: 11 }, (_, i) => `user-${i}`),
    });
    expect(result.ok).toBe(false);
  });
});

describe('isAccountMember / isConversationInAccount', () => {
  it('recognises members and rejects outsiders', async () => {
    const db = createFakeDb(seedTables());
    expect(await isAccountMember(db, ACCOUNT, TEAMMATE)).toBe(true);
    expect(await isAccountMember(db, ACCOUNT, OUTSIDER)).toBe(false);
  });

  it('recognises a conversation in the account', async () => {
    const db = createFakeDb(seedTables());
    expect(await isConversationInAccount(db, ACCOUNT, CONV)).toBe(true);
    expect(await isConversationInAccount(db, ACCOUNT, 'conv-nope')).toBe(
      false
    );
    expect(await isConversationInAccount(db, 'acct-2', CONV)).toBe(false);
  });
});

describe('listNotes', () => {
  it('returns the conversation notes oldest first', async () => {
    const db = createFakeDb(seedTables());
    const notes = await listNotes(db, ACCOUNT, CONV);
    expect(notes.map((n) => n.id)).toEqual(['note-1', 'note-2']);
  });

  it('reads as an empty list when the table is missing', async () => {
    const db = createFakeDb(seedTables(), new Set(['internal_notes']));
    expect(await listNotes(db, ACCOUNT, CONV)).toEqual([]);
  });
});

describe('createNote', () => {
  it('inserts the note and one mention row per @mentioned teammate', async () => {
    const tables = seedTables();
    const db = createFakeDb(tables);
    const note = await createNote(db, ACCOUNT, AUTHOR, {
      conversation_id: CONV,
      body: 'Please take this @Sam',
      mentioned_user_ids: [TEAMMATE],
    });
    expect(note.body).toBe('Please take this @Sam');
    expect(note.mentioned_user_ids).toEqual([TEAMMATE]);
    expect(tables.internal_notes).toHaveLength(3);
    const mentions = tables.internal_note_mentions.filter(
      (m) => m.note_id === note.id
    );
    expect(mentions).toHaveLength(1);
    expect(mentions[0]?.mentioned_user_id).toBe(TEAMMATE);
    expect(mentions[0]?.read_at).toBeUndefined();
  });

  it('creates no mention rows when nobody is mentioned', async () => {
    const tables = seedTables();
    const db = createFakeDb(tables);
    const before = tables.internal_note_mentions.length;
    await createNote(db, ACCOUNT, AUTHOR, {
      conversation_id: CONV,
      body: 'Just a note',
      mentioned_user_ids: [],
    });
    expect(tables.internal_note_mentions).toHaveLength(before);
  });
});

describe('mentions: listUnreadMentions / markMentionsRead', () => {
  it('lists only the caller’s unread mentions, newest first', async () => {
    const db = createFakeDb(seedTables());
    const mentions = await listUnreadMentions(db, ACCOUNT, TEAMMATE);
    expect(mentions.map((m) => m.id)).toEqual(['men-1']);
  });

  it('marks only the caller’s unread mentions read', async () => {
    const tables = seedTables();
    const db = createFakeDb(tables);
    const marked = await markMentionsRead(db, ACCOUNT, TEAMMATE);
    expect(marked).toBe(1);
    const own = tables.internal_note_mentions.filter(
      (m) => m.mentioned_user_id === TEAMMATE
    );
    expect(own.every((m) => m.read_at !== null)).toBe(true);
    // The author's own unread mention is untouched.
    expect(
      tables.internal_note_mentions.find((m) => m.id === 'men-3')?.read_at
    ).toBeNull();
  });

  it('marks only the listed ids when given', async () => {
    const tables = seedTables();
    const db = createFakeDb(tables);
    const marked = await markMentionsRead(db, ACCOUNT, TEAMMATE, ['men-2']);
    // men-2 was already read, so nothing new is marked.
    expect(marked).toBe(0);
    expect(
      tables.internal_note_mentions.find((m) => m.id === 'men-1')?.read_at
    ).toBeNull();
  });

  it('reads as an empty list when the mentions table is missing', async () => {
    const db = createFakeDb(
      seedTables(),
      new Set(['internal_note_mentions'])
    );
    expect(await listUnreadMentions(db, ACCOUNT, TEAMMATE)).toEqual([]);
  });
});
