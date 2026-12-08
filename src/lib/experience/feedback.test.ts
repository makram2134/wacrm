import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  getFeedbackForOrder,
  isValidRating,
  listFeedback,
  listPendingFeedbackOrders,
  saveFeedback,
  validateFeedbackInput,
} from './feedback';

type Row = Record<string, unknown>;

/** Same in-memory PostgREST stand-in as tickets.test.ts. */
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
        return { data: rows, error: null };
      }

      function applyWrite(): Row[] {
        if (pendingInsert) {
          const inserted = pendingInsert.map((row) => {
            const full: Row = {
              id: `gen-${++seq}`,
              created_at: '2026-12-08T12:00:00.000Z',
              ...row,
            };
            (tables[table] ??= []).push(full);
            return full;
          });
          pendingInsert = null;
          return inserted;
        }
        if (pendingUpdate) {
          const targets = (tables[table] ?? []).filter((row) =>
            filters.every((fn) => fn(row))
          );
          for (const row of targets) Object.assign(row, pendingUpdate);
          pendingUpdate = null;
          return targets;
        }
        return run().data ?? [];
      }

      const missing = () => ({
        data: null,
        error: {
          message: `relation "public.${table}" does not exist`,
          code: '42P01',
        },
      });

      const builder: Record<string, unknown> = {
        select() {
          return builder;
        },
        eq(col: string, value: unknown) {
          filters.push((row) => row[col] === value);
          return builder;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          orderBy = col;
          orderAsc = opts?.ascending !== false;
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
        single() {
          if (missingTables.has(table)) return Promise.resolve(missing());
          const written = applyWrite();
          const first = written[0] ?? null;
          return Promise.resolve({
            data: first,
            error: first
              ? null
              : { message: 'No rows found', code: 'PGRST116' },
          });
        },
        maybeSingle() {
          if (missingTables.has(table)) return Promise.resolve(missing());
          const written = applyWrite();
          return Promise.resolve({ data: written[0] ?? null, error: null });
        },
        then<R>(resolve: (result: unknown) => R) {
          return Promise.resolve(resolve(run()));
        },
      };
      return builder;
    },
  };
  return db as unknown as SupabaseClient;
}

function baseTables(): Record<string, Row[]> {
  return {
    orders: [
      {
        id: 'o1',
        account_id: 'a1',
        contact_id: 'c1',
        service_name: 'TikTok 1000 Likes',
        status: 'delivered',
        created_at: '2026-12-06T09:00:00.000Z',
      },
      {
        id: 'o2',
        account_id: 'a1',
        contact_id: 'c2',
        service_name: 'CapCut Pro PC',
        status: 'delivered',
        created_at: '2026-12-07T09:00:00.000Z',
      },
      {
        id: 'o3',
        account_id: 'a1',
        contact_id: 'c1',
        service_name: 'TikTok 1000 Likes',
        status: 'payment_done',
        created_at: '2026-12-08T09:00:00.000Z',
      },
    ],
    order_feedback: [
      {
        id: 'f1',
        account_id: 'a1',
        order_id: 'o1',
        rating: 5,
        comment: 'Great service',
        created_at: '2026-12-07T10:00:00.000Z',
      },
    ],
  };
}

describe('validateFeedbackInput', () => {
  it('accepts a rating with an optional comment', () => {
    expect(
      validateFeedbackInput({ order_id: 'o1', rating: 4, comment: ' Good ' })
    ).toEqual({
      ok: true,
      feedback: { order_id: 'o1', rating: 4, comment: 'Good' },
    });
  });

  it('accepts a rating without a comment', () => {
    expect(validateFeedbackInput({ order_id: 'o1', rating: 1 })).toEqual({
      ok: true,
      feedback: { order_id: 'o1', rating: 1, comment: null },
    });
  });

  it('rejects ratings outside 1..5 and other bad fields', () => {
    const result = validateFeedbackInput({
      order_id: '  ',
      rating: 6,
      comment: 'x'.repeat(1001),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain('order_id is required');
      expect(result.errors).toContain(
        'rating must be a whole number from 1 to 5'
      );
      expect(result.errors).toContain(
        'comment must be at most 1000 characters'
      );
    }
    expect(validateFeedbackInput({ order_id: 'o1', rating: 2.5 }).ok).toBe(
      false
    );
    expect(validateFeedbackInput({ order_id: 'o1', rating: '5' }).ok).toBe(
      false
    );
  });
});

describe('isValidRating', () => {
  it('accepts 1..5 integers only', () => {
    expect(isValidRating(1)).toBe(true);
    expect(isValidRating(5)).toBe(true);
    expect(isValidRating(0)).toBe(false);
    expect(isValidRating(6)).toBe(false);
    expect(isValidRating(3.5)).toBe(false);
  });
});

describe('listFeedback / getFeedbackForOrder', () => {
  it('lists feedback newest first and filters by order', async () => {
    const db = createFakeDb(baseTables());
    expect((await listFeedback(db, 'a1')).map((r) => r.id)).toEqual(['f1']);
    expect(await listFeedback(db, 'a1', 'o2')).toEqual([]);
    expect((await getFeedbackForOrder(db, 'a1', 'o1'))?.rating).toBe(5);
    expect(await getFeedbackForOrder(db, 'a1', 'o2')).toBeNull();
  });

  it('missing table reads as an empty list', async () => {
    const db = createFakeDb(baseTables(), new Set(['order_feedback']));
    expect(await listFeedback(db, 'a1')).toEqual([]);
    expect(await getFeedbackForOrder(db, 'a1', 'o1')).toBeNull();
  });
});

describe('listPendingFeedbackOrders', () => {
  it('returns delivered orders with no rating yet', async () => {
    const db = createFakeDb(baseTables());
    // o1 rated, o2 delivered unrated, o3 not delivered.
    const pending = await listPendingFeedbackOrders(db, 'a1');
    expect(pending.map((o) => o.id)).toEqual(['o2']);
  });

  it('missing orders table reads as empty', async () => {
    const db = createFakeDb(baseTables(), new Set(['orders']));
    expect(await listPendingFeedbackOrders(db, 'a1')).toEqual([]);
  });
});

describe('saveFeedback', () => {
  it('inserts a rating for a delivered order', async () => {
    const db = createFakeDb(baseTables());
    const row = await saveFeedback(db, 'a1', {
      order_id: 'o2',
      rating: 4,
      comment: null,
    });
    expect(row.rating).toBe(4);
    expect(row.order_id).toBe('o2');
  });

  it('saving again updates the existing row instead of duplicating', async () => {
    const db = createFakeDb(baseTables());
    const row = await saveFeedback(db, 'a1', {
      order_id: 'o1',
      rating: 3,
      comment: 'Changed my mind',
    });
    expect(row.id).toBe('f1');
    expect(row.rating).toBe(3);
    expect((await listFeedback(db, 'a1')).map((r) => r.id)).toEqual(['f1']);
  });

  it('rejects feedback for an undelivered order', async () => {
    const db = createFakeDb(baseTables());
    await expect(
      saveFeedback(db, 'a1', { order_id: 'o3', rating: 5 })
    ).rejects.toThrow('feedback can only be recorded for delivered orders');
  });

  it('rejects feedback for a missing order', async () => {
    const db = createFakeDb(baseTables());
    await expect(
      saveFeedback(db, 'a1', { order_id: 'nope', rating: 5 })
    ).rejects.toThrow('order not found');
  });
});
