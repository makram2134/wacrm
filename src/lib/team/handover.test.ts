import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  acknowledgeHandover,
  collectOpenChats,
  collectPendingOrders,
  createHandover,
  findInvalidHandoverIds,
  listHandovers,
  validateHandoverInput,
} from './handover';

type Row = Record<string, unknown>;

/**
 * Minimal in-memory PostgREST stand-in: supports the
 * select/eq/in/is/order/limit/range chain the handover module
 * drives, plus insert/update with select().single() and
 * maybeSingle(). Missing tables error as 42P01.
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
              acknowledged_at: null,
              acknowledged_by: null,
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
const FROM = 'user-outgoing';
const TO = 'user-incoming';
const OTHER = 'user-other';

function seedTables(): Record<string, Row[]> {
  return {
    conversations: [
      {
        id: 'conv-open',
        account_id: ACCOUNT,
        assigned_agent_id: FROM,
        status: 'open',
        updated_at: '2026-12-08T11:00:00.000Z',
      },
      {
        id: 'conv-pending',
        account_id: ACCOUNT,
        assigned_agent_id: FROM,
        status: 'pending',
        updated_at: '2026-12-08T10:00:00.000Z',
      },
      {
        id: 'conv-closed',
        account_id: ACCOUNT,
        assigned_agent_id: FROM,
        status: 'closed',
        updated_at: '2026-12-08T09:00:00.000Z',
      },
      {
        id: 'conv-theirs',
        account_id: ACCOUNT,
        assigned_agent_id: TO,
        status: 'open',
        updated_at: '2026-12-08T11:30:00.000Z',
      },
    ],
    orders: [
      {
        id: 'ord-placed',
        account_id: ACCOUNT,
        status: 'order_placed',
        created_at: '2026-12-08T10:00:00.000Z',
      },
      {
        id: 'ord-paid',
        account_id: ACCOUNT,
        status: 'payment_done',
        created_at: '2026-12-08T11:00:00.000Z',
      },
      {
        id: 'ord-delivered',
        account_id: ACCOUNT,
        status: 'delivered',
        created_at: '2026-12-08T09:00:00.000Z',
      },
    ],
    shift_handovers: [
      {
        id: 'ho-1',
        account_id: ACCOUNT,
        from_user_id: FROM,
        to_user_id: TO,
        open_conversation_ids: ['conv-open'],
        pending_order_ids: ['ord-placed'],
        note: 'Two chats need a reply.',
        created_at: '2026-12-08T17:00:00.000Z',
        acknowledged_at: null,
        acknowledged_by: null,
      },
      {
        id: 'ho-2',
        account_id: ACCOUNT,
        from_user_id: FROM,
        to_user_id: null,
        open_conversation_ids: [],
        pending_order_ids: [],
        note: 'Open handover for the night shift.',
        created_at: '2026-12-08T16:00:00.000Z',
        acknowledged_at: '2026-12-08T16:30:00.000Z',
        acknowledged_by: TO,
      },
    ],
  };
}

describe('validateHandoverInput', () => {
  it('accepts a handover with a recipient, chats, orders and a note', () => {
    const result = validateHandoverInput({
      to_user_id: TO,
      open_conversation_ids: ['conv-open'],
      pending_order_ids: ['ord-placed'],
      note: '  Handle the callback first  ',
    });
    expect(result).toEqual({
      ok: true,
      handover: {
        to_user_id: TO,
        open_conversation_ids: ['conv-open'],
        pending_order_ids: ['ord-placed'],
        note: 'Handle the callback first',
      },
    });
  });

  it('accepts a note-only open handover', () => {
    const result = validateHandoverInput({ note: 'Quiet shift.' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.handover.to_user_id).toBeNull();
      expect(result.handover.open_conversation_ids).toEqual([]);
    }
  });

  it('rejects a handover with nothing in it', () => {
    const result = validateHandoverInput({});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain(
        'handover needs at least one open chat, pending order or note'
      );
    }
  });

  it('rejects an over-long note and an over-long id list', () => {
    const result = validateHandoverInput({
      note: 'x'.repeat(2001),
      open_conversation_ids: Array.from(
        { length: 51 },
        (_, i) => `conv-${i}`
      ),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain(
        'note must be at most 2000 characters'
      );
      expect(result.errors).toContain(
        'open_conversation_ids must contain at most 50 ids'
      );
    }
  });
});

describe('collectOpenChats / collectPendingOrders', () => {
  it('collects only the outgoing agent’s open or pending chats', async () => {
    const db = createFakeDb(seedTables());
    const chats = await collectOpenChats(db, ACCOUNT, FROM);
    expect(chats).toEqual(['conv-open', 'conv-pending']);
  });

  it('collects only pending orders, newest first', async () => {
    const db = createFakeDb(seedTables());
    const orders = await collectPendingOrders(db, ACCOUNT);
    expect(orders).toEqual(['ord-paid', 'ord-placed']);
  });
});

describe('findInvalidHandoverIds', () => {
  it('flags ids outside the account or not pending', async () => {
    const db = createFakeDb(seedTables());
    const invalid = await findInvalidHandoverIds(
      db,
      ACCOUNT,
      ['conv-open', 'conv-ghost'],
      ['ord-placed', 'ord-delivered']
    );
    expect(invalid).toEqual({
      conversations: ['conv-ghost'],
      orders: ['ord-delivered'],
    });
  });

  it('passes clean id lists', async () => {
    const db = createFakeDb(seedTables());
    expect(
      await findInvalidHandoverIds(db, ACCOUNT, ['conv-open'], ['ord-paid'])
    ).toEqual({ conversations: [], orders: [] });
  });
});

describe('createHandover / listHandovers', () => {
  it('records a handover without touching chats or orders', async () => {
    const tables = seedTables();
    const db = createFakeDb(tables);
    const handover = await createHandover(db, ACCOUNT, FROM, {
      to_user_id: TO,
      open_conversation_ids: ['conv-open'],
      pending_order_ids: ['ord-paid'],
      note: 'Please follow up.',
    });
    expect(handover.from_user_id).toBe(FROM);
    expect(handover.to_user_id).toBe(TO);
    expect(handover.acknowledged_at).toBeNull();
    expect(tables.shift_handovers).toHaveLength(3);
    // The snapshot is a record, not a reassignment.
    expect(
      tables.conversations.find((c) => c.id === 'conv-open')
        ?.assigned_agent_id
    ).toBe(FROM);
  });

  it('lists handovers newest first and filters to unacknowledged', async () => {
    const db = createFakeDb(seedTables());
    const all = await listHandovers(db, ACCOUNT);
    expect(all.map((h) => h.id)).toEqual(['ho-1', 'ho-2']);
    const pending = await listHandovers(db, ACCOUNT, {
      onlyUnacknowledged: true,
    });
    expect(pending.map((h) => h.id)).toEqual(['ho-1']);
    const toMe = await listHandovers(db, ACCOUNT, { toUserId: TO });
    expect(toMe.map((h) => h.id)).toEqual(['ho-1']);
  });

  it('reads as an empty list when the table is missing', async () => {
    const db = createFakeDb(seedTables(), new Set(['shift_handovers']));
    expect(await listHandovers(db, ACCOUNT)).toEqual([]);
  });
});

describe('acknowledgeHandover', () => {
  it('lets the named recipient acknowledge', async () => {
    const tables = seedTables();
    const db = createFakeDb(tables);
    const acked = await acknowledgeHandover(db, ACCOUNT, 'ho-1', TO);
    expect(acked?.acknowledged_by).toBe(TO);
    expect(acked?.acknowledged_at).not.toBeNull();
  });

  it('refuses a third party and a second acknowledgement', async () => {
    const db = createFakeDb(seedTables());
    expect(await acknowledgeHandover(db, ACCOUNT, 'ho-1', OTHER)).toBeNull();
    expect(await acknowledgeHandover(db, ACCOUNT, 'ho-2', TO)).toBeNull();
  });

  it('lets any agent acknowledge an open handover', async () => {
    const tables = seedTables();
    // Reopen the open handover for this check.
    const open = tables.shift_handovers.find((h) => h.id === 'ho-2');
    if (open) {
      open.acknowledged_at = null;
      open.acknowledged_by = null;
    }
    const db = createFakeDb(tables);
    const acked = await acknowledgeHandover(db, ACCOUNT, 'ho-2', OTHER);
    expect(acked?.acknowledged_by).toBe(OTHER);
  });
});
