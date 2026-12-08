import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  addDeliveryProof,
  getProofsForOrder,
  isDeliveryProofKind,
  listDeliveryProofs,
  validateDeliveryProofInput,
} from './delivery-proof';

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
        single() {
          if (missingTables.has(table)) return Promise.resolve(missing());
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
            return Promise.resolve({ data: inserted[0], error: null });
          }
          const { data } = run();
          const first = data?.[0] ?? null;
          return Promise.resolve({
            data: first,
            error: first
              ? null
              : { message: 'No rows found', code: 'PGRST116' },
          });
        },
        maybeSingle() {
          if (missingTables.has(table)) return Promise.resolve(missing());
          const { data } = run();
          return Promise.resolve({ data: data?.[0] ?? null, error: null });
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
        status: 'delivered',
        created_at: '2026-12-06T09:00:00.000Z',
      },
      {
        id: 'o2',
        account_id: 'a1',
        status: 'payment_done',
        created_at: '2026-12-08T09:00:00.000Z',
      },
    ],
    delivery_proofs: [
      {
        id: 'p1',
        account_id: 'a1',
        order_id: 'o1',
        kind: 'screenshot',
        media_url: 'https://example.com/proof.png',
        note: null,
        created_at: '2026-12-07T10:00:00.000Z',
      },
    ],
  };
}

describe('validateDeliveryProofInput', () => {
  it('accepts a screenshot proof with a URL', () => {
    expect(
      validateDeliveryProofInput({
        order_id: 'o1',
        kind: 'screenshot',
        media_url: 'https://example.com/proof.png',
      })
    ).toEqual({
      ok: true,
      proof: {
        order_id: 'o1',
        kind: 'screenshot',
        media_url: 'https://example.com/proof.png',
        note: null,
      },
    });
  });

  it('accepts a note proof with text', () => {
    expect(
      validateDeliveryProofInput({
        order_id: 'o1',
        kind: 'note',
        note: 'Left at reception',
      })
    ).toEqual({
      ok: true,
      proof: {
        order_id: 'o1',
        kind: 'note',
        media_url: null,
        note: 'Left at reception',
      },
    });
  });

  it('rejects a screenshot without a URL and a note without text', () => {
    expect(
      validateDeliveryProofInput({ order_id: 'o1', kind: 'screenshot' })
    ).toEqual({
      ok: false,
      errors: ['media_url is required for a screenshot proof'],
    });
    expect(
      validateDeliveryProofInput({ order_id: 'o1', kind: 'note', note: '  ' })
    ).toEqual({
      ok: false,
      errors: ['note is required for a note proof'],
    });
  });

  it('rejects a non-http URL and an unknown kind', () => {
    const badUrl = validateDeliveryProofInput({
      order_id: 'o1',
      kind: 'screenshot',
      media_url: 'ftp://example.com/x.png',
    });
    expect(badUrl.ok).toBe(false);
    if (!badUrl.ok) {
      expect(badUrl.errors).toContain(
        'media_url must start with http:// or https://'
      );
    }
    expect(
      validateDeliveryProofInput({ order_id: 'o1', kind: 'video' }).ok
    ).toBe(false);
  });
});

describe('isDeliveryProofKind', () => {
  it('accepts screenshot and note only', () => {
    expect(isDeliveryProofKind('screenshot')).toBe(true);
    expect(isDeliveryProofKind('note')).toBe(true);
    expect(isDeliveryProofKind('video')).toBe(false);
  });
});

describe('listDeliveryProofs / getProofsForOrder', () => {
  it('lists proofs and filters by order', async () => {
    const db = createFakeDb(baseTables());
    expect((await listDeliveryProofs(db, 'a1')).map((r) => r.id)).toEqual([
      'p1',
    ]);
    expect(await getProofsForOrder(db, 'a1', 'o2')).toEqual([]);
  });

  it('missing table reads as an empty list', async () => {
    const db = createFakeDb(baseTables(), new Set(['delivery_proofs']));
    expect(await listDeliveryProofs(db, 'a1')).toEqual([]);
  });
});

describe('addDeliveryProof', () => {
  it('attaches a note proof to a delivered order', async () => {
    const db = createFakeDb(baseTables());
    const row = await addDeliveryProof(db, 'a1', {
      order_id: 'o1',
      kind: 'note',
      note: 'Handed over in person',
    });
    expect(row.kind).toBe('note');
    expect(row.note).toBe('Handed over in person');
    expect((await getProofsForOrder(db, 'a1', 'o1')).length).toBe(2);
  });

  it('rejects proof for an undelivered order', async () => {
    const db = createFakeDb(baseTables());
    await expect(
      addDeliveryProof(db, 'a1', {
        order_id: 'o2',
        kind: 'note',
        note: 'Too early',
      })
    ).rejects.toThrow(
      'delivery proof can only be attached to delivered orders'
    );
  });

  it('rejects proof for a missing order', async () => {
    const db = createFakeDb(baseTables());
    await expect(
      addDeliveryProof(db, 'a1', {
        order_id: 'nope',
        kind: 'note',
        note: 'x',
      })
    ).rejects.toThrow('order not found');
  });
});
