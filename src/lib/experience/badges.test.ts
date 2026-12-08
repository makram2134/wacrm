import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  fetchVerifiedBuyer,
  getContactBadges,
  isVerifiedBuyer,
  isVipContact,
  sortVipFirst,
} from './badges';

type Row = Record<string, unknown>;

/** Minimal in-memory PostgREST stand-in (select/eq/order/range). */
function createFakeDb(
  tables: Record<string, Row[]>,
  options: { missingTables?: Set<string> } = {}
): SupabaseClient {
  const db = {
    from(table: string) {
      const filters: ((row: Row) => boolean)[] = [];
      let window: [number, number] | null = null;

      function run(): { data: Row[] | null; error: { message: string; code?: string } | null } {
        if (options.missingTables?.has(table)) {
          return {
            data: null,
            error: { message: `relation "public.${table}" does not exist`, code: '42P01' },
          };
        }
        let rows = (tables[table] ?? []).filter((row) => filters.every((fn) => fn(row)));
        if (window) rows = rows.slice(window[0], window[1] + 1);
        return { data: rows, error: null };
      }

      const builder: Record<string, unknown> = {
        select() {
          return builder;
        },
        eq(col: string, value: unknown) {
          filters.push((row) => row[col] === value);
          return builder;
        },
        order() {
          return builder;
        },
        range(from: number, to: number) {
          window = [from, to];
          return builder;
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

describe('isVipContact / isVerifiedBuyer / getContactBadges', () => {
  it('reads the VIP flag only when explicitly true', () => {
    expect(isVipContact({ is_vip: true })).toBe(true);
    expect(isVipContact({ is_vip: false })).toBe(false);
    expect(isVipContact({})).toBe(false);
    expect(isVipContact(null)).toBe(false);
    expect(isVipContact(undefined)).toBe(false);
  });

  it('verified buyer needs at least one delivered order', () => {
    expect(isVerifiedBuyer(1)).toBe(true);
    expect(isVerifiedBuyer(0)).toBe(false);
    expect(getContactBadges({ isVip: true, deliveredOrderCount: 2 })).toEqual({
      vip: true,
      verifiedBuyer: true,
    });
    expect(getContactBadges({ isVip: false, deliveredOrderCount: 0 })).toEqual({
      vip: false,
      verifiedBuyer: false,
    });
  });
});

describe('fetchVerifiedBuyer', () => {
  const tables: Record<string, Row[]> = {
    orders: [
      { id: 'o1', account_id: 'a1', contact_id: 'c1', status: 'delivered' },
      { id: 'o2', account_id: 'a1', contact_id: 'c2', status: 'payment_done' },
    ],
  };

  it('is true only with a delivered order', async () => {
    const db = createFakeDb(tables);
    await expect(fetchVerifiedBuyer(db, 'a1', 'c1')).resolves.toBe(true);
    await expect(fetchVerifiedBuyer(db, 'a1', 'c2')).resolves.toBe(false);
    await expect(fetchVerifiedBuyer(db, 'a1', 'c3')).resolves.toBe(false);
  });

  it('reads a missing orders table as not verified, never a 500', async () => {
    const db = createFakeDb(tables, { missingTables: new Set(['orders']) });
    await expect(fetchVerifiedBuyer(db, 'a1', 'c1')).resolves.toBe(false);
  });
});

describe('sortVipFirst', () => {
  it('moves VIP conversations to the top and keeps the rest in order', () => {
    const rows = [
      { id: 'a', contact: { is_vip: false } },
      { id: 'b', contact: { is_vip: true } },
      { id: 'c', contact: {} },
      { id: 'd', contact: { is_vip: true } },
      { id: 'e', contact: null },
    ];
    expect(sortVipFirst(rows).map((r) => r.id)).toEqual(['b', 'd', 'a', 'c', 'e']);
    // The input is not mutated.
    expect(rows.map((r) => r.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('leaves an all-non-VIP list untouched', () => {
    const rows = [
      { id: 'a', contact: { is_vip: false } },
      { id: 'b', contact: {} },
    ];
    expect(sortVipFirst(rows).map((r) => r.id)).toEqual(['a', 'b']);
  });
});
