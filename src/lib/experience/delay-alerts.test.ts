import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  computeExpectedDeliveryAt,
  DEFAULT_ORDER_DELAY_HOURS,
  getOrderDelayHours,
  isOrderOverdue,
  listOverdueOrders,
} from './delay-alerts';

type Row = Record<string, unknown>;

/** In-memory PostgREST stand-in (select/eq/order/range/maybeSingle). */
function createFakeDb(
  tables: Record<string, Row[]>,
  missingTables: Set<string> = new Set()
): SupabaseClient {
  const db = {
    from(table: string) {
      const filters: ((row: Row) => boolean)[] = [];
      let orderBy: string | null = null;
      let orderAsc = true;
      let window: [number, number] | null = null;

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
        maybeSingle() {
          if (missingTables.has(table)) {
            return Promise.resolve({
              data: null,
              error: {
                message: `relation "public.${table}" does not exist`,
                code: '42P01',
              },
            });
          }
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

const NOW = new Date('2026-12-08T12:00:00.000Z');

function baseTables(): Record<string, Row[]> {
  return {
    experience_settings: [{ account_id: 'a1', order_delay_hours: 48 }],
    orders: [
      // Created 2026-12-05 09:00, 48h threshold -> expected 12-07 09:00: overdue.
      {
        id: 'o1',
        account_id: 'a1',
        status: 'order_placed',
        created_at: '2026-12-05T09:00:00.000Z',
      },
      // Created 12-07 13:00 -> expected 12-09 13:00: not overdue yet.
      {
        id: 'o2',
        account_id: 'a1',
        status: 'payment_done',
        created_at: '2026-12-07T13:00:00.000Z',
      },
      // Delivered long ago: never overdue.
      {
        id: 'o3',
        account_id: 'a1',
        status: 'delivered',
        created_at: '2026-12-01T09:00:00.000Z',
      },
      // Cancelled long ago: never overdue.
      {
        id: 'o4',
        account_id: 'a1',
        status: 'cancelled',
        created_at: '2026-12-01T09:00:00.000Z',
      },
    ],
  };
}

describe('computeExpectedDeliveryAt', () => {
  it('adds the threshold to created_at', () => {
    expect(computeExpectedDeliveryAt('2026-12-05T09:00:00.000Z', 48)).toBe(
      '2026-12-07T09:00:00.000Z'
    );
  });

  it('returns null for an unusable timestamp', () => {
    expect(computeExpectedDeliveryAt('not-a-date', 48)).toBeNull();
  });
});

describe('isOrderOverdue', () => {
  it('flags open orders past the threshold only', () => {
    expect(
      isOrderOverdue(
        { status: 'order_placed', created_at: '2026-12-05T09:00:00.000Z' },
        48,
        NOW
      )
    ).toBe(true);
    expect(
      isOrderOverdue(
        { status: 'payment_done', created_at: '2026-12-07T13:00:00.000Z' },
        48,
        NOW
      )
    ).toBe(false);
    expect(
      isOrderOverdue(
        { status: 'delivered', created_at: '2026-12-01T09:00:00.000Z' },
        48,
        NOW
      )
    ).toBe(false);
    expect(
      isOrderOverdue(
        { status: 'cancelled', created_at: '2026-12-01T09:00:00.000Z' },
        48,
        NOW
      )
    ).toBe(false);
  });

  it('is not overdue exactly at the expected time', () => {
    expect(
      isOrderOverdue(
        { status: 'order_placed', created_at: '2026-12-06T12:00:00.000Z' },
        48,
        NOW
      )
    ).toBe(false);
  });
});

describe('getOrderDelayHours', () => {
  it('reads the stored threshold', async () => {
    const db = createFakeDb(baseTables());
    expect(await getOrderDelayHours(db, 'a1')).toBe(48);
  });

  it('falls back to the default when the table or row is missing', async () => {
    const missing = createFakeDb(
      baseTables(),
      new Set(['experience_settings'])
    );
    expect(await getOrderDelayHours(missing, 'a1')).toBe(
      DEFAULT_ORDER_DELAY_HOURS
    );
    const noRow = createFakeDb({ experience_settings: [] });
    expect(await getOrderDelayHours(noRow, 'a1')).toBe(
      DEFAULT_ORDER_DELAY_HOURS
    );
  });

  it('falls back to the default for a non-positive stored value', async () => {
    const db = createFakeDb({
      experience_settings: [{ account_id: 'a1', order_delay_hours: 0 }],
    });
    expect(await getOrderDelayHours(db, 'a1')).toBe(DEFAULT_ORDER_DELAY_HOURS);
  });
});

describe('listOverdueOrders', () => {
  it('lists only overdue open orders, oldest first, with expected time', async () => {
    const db = createFakeDb(baseTables());
    const summary = await listOverdueOrders(db, 'a1', NOW);
    expect(summary.threshold_hours).toBe(48);
    expect(summary.overdue.map((o) => o.order.id)).toEqual(['o1']);
    expect(summary.overdue[0].expected_delivery_at).toBe(
      '2026-12-07T09:00:00.000Z'
    );
    // 2026-12-07 09:00 -> 2026-12-08 12:00 is 27 hours.
    expect(summary.overdue[0].overdue_hours).toBe(27);
  });

  it('honours a custom threshold', async () => {
    const tables = baseTables();
    tables.experience_settings = [{ account_id: 'a1', order_delay_hours: 72 }];
    const db = createFakeDb(tables);
    // o1 expected 12-08 09:00 under 72h: still overdue at 12:00.
    // o2 expected 12-10 13:00: not overdue.
    const summary = await listOverdueOrders(db, 'a1', NOW);
    expect(summary.threshold_hours).toBe(72);
    expect(summary.overdue.map((o) => o.order.id)).toEqual(['o1']);
  });

  it('missing orders table reads as no overdue orders', async () => {
    const db = createFakeDb(baseTables(), new Set(['orders']));
    const summary = await listOverdueOrders(db, 'a1', NOW);
    expect(summary).toEqual({ threshold_hours: 48, overdue: [] });
  });
});
