import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { getLeadScore, scoreLead } from './lead-scoring';

type Row = Record<string, unknown>;

/** Minimal in-memory PostgREST stand-in (select/eq/in/order/range/maybeSingle). */
function createFakeDb(
  tables: Record<string, Row[]>,
  options: { missingTables?: Set<string> } = {}
): SupabaseClient {
  const db = {
    from(table: string) {
      const filters: ((row: Row) => boolean)[] = [];
      let orderBy: string | null = null;
      let orderAsc = true;
      let window: [number, number] | null = null;

      function run(): { data: Row[] | null; error: { message: string; code?: string } | null } {
        if (options.missingTables?.has(table)) {
          return {
            data: null,
            error: { message: `relation "public.${table}" does not exist`, code: '42P01' },
          };
        }
        let rows = (tables[table] ?? []).filter((row) => filters.every((fn) => fn(row)));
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
        in(col: string, values: readonly unknown[]) {
          const allowed = new Set(values);
          filters.push((row) => allowed.has(row[col]));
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
          const { data, error } = run();
          if (error) return Promise.resolve({ data: null, error });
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

describe('scoreLead (pure)', () => {
  it('scores a cold contact at 0 with no activity', () => {
    const result = scoreLead({ replyCount: 0, orderCount: 0, lastActivityAt: null, now: NOW });
    expect(result).toEqual({
      score: 0,
      band: 'cold',
      replyCount: 0,
      orderCount: 0,
      lastActivityAt: null,
    });
  });

  it('scores hot: many replies + orders + recent activity', () => {
    // 20 replies * 2 = 40, 5 orders * 8 = 40, ≤7d = 20 → 100
    const result = scoreLead({
      replyCount: 25,
      orderCount: 9,
      lastActivityAt: '2026-12-07T12:00:00.000Z',
      now: NOW,
    });
    expect(result.score).toBe(100);
    expect(result.band).toBe('hot');
  });

  it('caps replies at 20 and orders at 5', () => {
    const result = scoreLead({
      replyCount: 100,
      orderCount: 100,
      lastActivityAt: null,
      now: NOW,
    });
    expect(result.score).toBe(80);
    expect(result.band).toBe('hot');
  });

  it('uses the recency buckets: 30d → 12, 90d → 5, older → 0', () => {
    expect(
      scoreLead({ replyCount: 0, orderCount: 0, lastActivityAt: '2026-11-20T12:00:00.000Z', now: NOW }).score
    ).toBe(12);
    expect(
      scoreLead({ replyCount: 0, orderCount: 0, lastActivityAt: '2026-10-01T12:00:00.000Z', now: NOW }).score
    ).toBe(5);
    expect(
      scoreLead({ replyCount: 0, orderCount: 0, lastActivityAt: '2026-08-01T12:00:00.000Z', now: NOW }).score
    ).toBe(0);
  });

  it('bands: warm at 30, hot at 60', () => {
    // 10 replies = 20 + 30d recency 12 = 32 → warm
    expect(
      scoreLead({ replyCount: 10, orderCount: 0, lastActivityAt: '2026-11-20T12:00:00.000Z', now: NOW }).band
    ).toBe('warm');
    // 1 order = 8 + 7d recency 20 + 1 reply 2 = 30 → warm, not hot
    expect(
      scoreLead({ replyCount: 1, orderCount: 1, lastActivityAt: '2026-12-05T12:00:00.000Z', now: NOW }).band
    ).toBe('warm');
    // 3 orders = 24 + 7d 20 + 8 replies 16 = 60 → hot
    expect(
      scoreLead({ replyCount: 8, orderCount: 3, lastActivityAt: '2026-12-05T12:00:00.000Z', now: NOW }).band
    ).toBe('hot');
  });

  it('clamps negative counts and treats a future timestamp as just now', () => {
    const result = scoreLead({
      replyCount: -5,
      orderCount: -2,
      lastActivityAt: '2026-12-09T12:00:00.000Z',
      now: NOW,
    });
    expect(result.score).toBe(20);
    expect(result.replyCount).toBe(0);
  });
});

function baseTables(): Record<string, Row[]> {
  return {
    contacts: [
      { id: 'c1', account_id: 'a1', is_vip: true },
      { id: 'c2', account_id: 'a1', is_vip: false },
    ],
    orders: [
      { id: 'o1', account_id: 'a1', contact_id: 'c1', status: 'delivered' },
      { id: 'o2', account_id: 'a1', contact_id: 'c1', status: 'payment_done' },
      { id: 'o3', account_id: 'a1', contact_id: 'c2', status: 'order_placed' },
    ],
    conversations: [
      {
        id: 'conv1',
        account_id: 'a1',
        contact_id: 'c1',
        last_inbound_at: '2026-12-08T10:00:00.000Z',
        updated_at: '2026-12-08T10:00:00.000Z',
      },
      {
        id: 'conv2',
        account_id: 'a1',
        contact_id: 'c2',
        last_inbound_at: null,
        updated_at: '2026-11-01T10:00:00.000Z',
      },
    ],
    messages: [
      { id: 'm1', conversation_id: 'conv1', sender_type: 'customer' },
      { id: 'm2', conversation_id: 'conv1', sender_type: 'customer' },
      { id: 'm3', conversation_id: 'conv1', sender_type: 'agent' },
      { id: 'm4', conversation_id: 'conv2', sender_type: 'customer' },
    ],
  };
}

describe('getLeadScore (query helper)', () => {
  it('combines replies, orders, recency, VIP and verified-buyer', async () => {
    const db = createFakeDb(baseTables());
    const result = await getLeadScore(db, 'a1', 'c1', NOW);
    // 2 replies * 2 = 4, 2 orders * 8 = 16, ≤7d = 20 → 40 → warm
    expect(result.score).toBe(40);
    expect(result.band).toBe('warm');
    expect(result.replyCount).toBe(2);
    expect(result.orderCount).toBe(2);
    expect(result.lastActivityAt).toBe('2026-12-08T10:00:00.000Z');
    expect(result.isVip).toBe(true);
    expect(result.isVerifiedBuyer).toBe(true);
  });

  it('falls back to updated_at when last_inbound_at is null', async () => {
    const db = createFakeDb(baseTables());
    const result = await getLeadScore(db, 'a1', 'c2', NOW);
    // 1 reply * 2 = 2, 1 order * 8 = 8, 2026-11-01 is 37d old → 5 → 15 → cold
    expect(result.score).toBe(15);
    expect(result.band).toBe('cold');
    expect(result.lastActivityAt).toBe('2026-11-01T10:00:00.000Z');
    expect(result.isVerifiedBuyer).toBe(false);
  });

  it('reads a missing orders table as zero, never a 500', async () => {
    const db = createFakeDb(baseTables(), { missingTables: new Set(['orders']) });
    const result = await getLeadScore(db, 'a1', 'c1', NOW);
    expect(result.orderCount).toBe(0);
    expect(result.isVerifiedBuyer).toBe(false);
    expect(result.score).toBe(24); // 4 replies-points + 20 recency
  });

  it('scores a contact with no conversations on orders alone', async () => {
    const tables = baseTables();
    tables.conversations = tables.conversations.filter((c) => c.contact_id !== 'c1');
    const db = createFakeDb(tables);
    const result = await getLeadScore(db, 'a1', 'c1', NOW);
    expect(result.replyCount).toBe(0);
    expect(result.lastActivityAt).toBeNull();
    expect(result.score).toBe(16); // 2 orders * 8
  });
});
