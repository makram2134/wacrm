import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { resolveSegmentContacts, validateSegmentRules } from './segments';

type Row = Record<string, unknown>;

interface FakeDbOptions {
  /** Tables that error as "does not exist" (42P01). */
  missingTables?: Set<string>;
  /** Columns that error as missing (42703). */
  missingColumns?: Set<string>;
}

/**
 * Minimal in-memory PostgREST stand-in: supports the select/eq/ilike/
 * in/order/range/limit chain `fetchAllPages` drives, plus single().
 * `then` resolves `{ data, error }` like the real client.
 */
function createFakeDb(
  tables: Record<string, Row[]>,
  options: FakeDbOptions = {}
): SupabaseClient {
  const db = {
    from(table: string) {
      const filters: ((row: Row) => boolean)[] = [];
      let cols = '*';
      let orderBy: string | null = null;
      let orderAsc = true;
      let window: [number, number] | null = null;

      function run(): {
        data: Row[] | null;
        error: { message: string; code?: string } | null;
      } {
        if (options.missingTables?.has(table)) {
          return {
            data: null,
            error: {
              message: `relation "public.${table}" does not exist`,
              code: '42P01',
            },
          };
        }
        for (const col of options.missingColumns ?? []) {
          if (cols.includes(col)) {
            return {
              data: null,
              error: {
                message: `column ${table}.${col} does not exist`,
                code: '42703',
              },
            };
          }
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
        select(columns: string) {
          cols = columns;
          return builder;
        },
        eq(col: string, value: unknown) {
          filters.push((row) => row[col] === value);
          return builder;
        },
        neq(col: string, value: unknown) {
          filters.push((row) => row[col] !== value);
          return builder;
        },
        ilike(col: string, pattern: string) {
          const needle = pattern
            .replace(/%/g, '')
            .replace(/\\(.)/g, '$1')
            .toLowerCase();
          filters.push((row) =>
            String(row[col] ?? '')
              .toLowerCase()
              .includes(needle)
          );
          return builder;
        },
        in(col: string, values: readonly unknown[]) {
          const allowed = new Set(values);
          filters.push((row) => allowed.has(row[col]));
          return builder;
        },
        lte(col: string, value: unknown) {
          filters.push((row) => String(row[col] ?? '') <= String(value));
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
        limit(n: number) {
          window = [0, n - 1];
          return builder;
        },
        single() {
          const { data, error } = run();
          if (error) return Promise.resolve({ data: null, error });
          const first = data?.[0] ?? null;
          return Promise.resolve({
            data: first,
            error: first
              ? null
              : { message: 'No rows found', code: 'PGRST116' },
          });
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
    contacts: [
      { id: 'c1', account_id: 'a1', phone: '+111', name: 'One' },
      { id: 'c2', account_id: 'a1', phone: '+222', name: 'Two' },
      { id: 'c3', account_id: 'a1', phone: '+333', name: 'Three' },
      { id: 'c4', account_id: 'a2', phone: '+444', name: 'Other account' },
    ],
    orders: [
      {
        id: 'o1',
        account_id: 'a1',
        contact_id: 'c1',
        service_name: 'TikTok 1000 Likes',
      },
      {
        id: 'o2',
        account_id: 'a1',
        contact_id: 'c1',
        service_name: 'TikTok 1000 Likes',
      },
      {
        id: 'o3',
        account_id: 'a1',
        contact_id: 'c2',
        service_name: 'CapCut Pro PC',
      },
    ],
    contact_tags: [
      { id: 'ct1', contact_id: 'c1', tag_id: 't-vip' },
      { id: 'ct2', contact_id: 'c3', tag_id: 't-vip' },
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
        last_inbound_at: '2026-11-01T10:00:00.000Z',
        updated_at: '2026-11-01T10:00:00.000Z',
      },
      {
        id: 'conv3',
        account_id: 'a1',
        contact_id: 'c3',
        last_inbound_at: null,
        updated_at: '2026-12-07T10:00:00.000Z',
      },
    ],
  };
}

describe('validateSegmentRules', () => {
  it('accepts an empty array (means all)', () => {
    expect(validateSegmentRules([])).toEqual({ ok: true, rules: [] });
  });

  it('accepts every rule kind', () => {
    expect(
      validateSegmentRules([
        { kind: 'all' },
        { kind: 'service_buyers', service_name: 'TikTok 1000 Likes' },
        { kind: 'inactive_days', days: 30 },
        { kind: 'tag', tag_id: 't-vip' },
        { kind: 'has_orders', min_orders: 2 },
        { kind: 'no_orders' },
      ])
    ).toEqual({
      ok: true,
      rules: [
        { kind: 'all' },
        { kind: 'service_buyers', service_name: 'TikTok 1000 Likes' },
        { kind: 'inactive_days', days: 30 },
        { kind: 'tag', tag_id: 't-vip' },
        { kind: 'has_orders', min_orders: 2 },
        { kind: 'no_orders' },
      ],
    });
  });

  it('rejects a non-array payload', () => {
    const result = validateSegmentRules({ kind: 'all' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toEqual(['rules must be an array']);
  });

  it('rejects an unknown kind and collects every bad rule', () => {
    const result = validateSegmentRules([
      { kind: 'all' },
      { kind: 'mystery' },
      { kind: 'service_buyers' },
      { kind: 'inactive_days', days: 0 },
      { kind: 'inactive_days', days: 1.5 },
      { kind: 'tag', tag_id: '  ' },
      { kind: 'has_orders', min_orders: -2 },
      'nope',
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toHaveLength(7);
      expect(result.errors[0]).toContain('mystery');
      expect(result.errors).toContain('rules[2].service_name is required');
      expect(result.errors).toContain(
        'rules[3].days must be a whole number greater than 0'
      );
      expect(result.errors).toContain('rules[5].tag_id is required');
      expect(result.errors).toContain(
        'rules[6].min_orders must be a whole number greater than 0'
      );
      expect(result.errors).toContain('rules[7] must be an object');
    }
  });

  it('trims string params', () => {
    expect(
      validateSegmentRules([
        { kind: 'service_buyers', service_name: '  TikTok  ' },
      ])
    ).toEqual({
      ok: true,
      rules: [{ kind: 'service_buyers', service_name: 'TikTok' }],
    });
  });
});

describe('resolveSegmentContacts', () => {
  it('empty rules return every contact in the account only', async () => {
    const db = createFakeDb(baseTables());
    const contacts = await resolveSegmentContacts(db, 'a1', [], NOW);
    expect(contacts.map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);
  });

  it('service_buyers matches service_name case-insensitively', async () => {
    const db = createFakeDb(baseTables());
    const contacts = await resolveSegmentContacts(
      db,
      'a1',
      [{ kind: 'service_buyers', service_name: 'tiktok 1000 likes' }],
      NOW
    );
    expect(contacts.map((c) => c.id)).toEqual(['c1']);
  });

  it('tag matches contacts carrying the tag', async () => {
    const db = createFakeDb(baseTables());
    const contacts = await resolveSegmentContacts(
      db,
      'a1',
      [{ kind: 'tag', tag_id: 't-vip' }],
      NOW
    );
    expect(contacts.map((c) => c.id)).toEqual(['c1', 'c3']);
  });

  it('has_orders counts orders per contact', async () => {
    const db = createFakeDb(baseTables());
    const contacts = await resolveSegmentContacts(
      db,
      'a1',
      [{ kind: 'has_orders', min_orders: 2 }],
      NOW
    );
    expect(contacts.map((c) => c.id)).toEqual(['c1']);
  });

  it('no_orders returns contacts without any order', async () => {
    const db = createFakeDb(baseTables());
    const contacts = await resolveSegmentContacts(
      db,
      'a1',
      [{ kind: 'no_orders' }],
      NOW
    );
    expect(contacts.map((c) => c.id)).toEqual(['c3']);
  });

  it('inactive_days uses last_inbound_at; never-inbound counts as inactive', async () => {
    const db = createFakeDb(baseTables());
    const contacts = await resolveSegmentContacts(
      db,
      'a1',
      [{ kind: 'inactive_days', days: 30 }],
      NOW
    );
    // c1 inbound 2h ago (active), c2 inbound 37 days ago (inactive),
    // c3 conversation but no inbound ever (inactive).
    expect(contacts.map((c) => c.id)).toEqual(['c2', 'c3']);
  });

  it('inactive_days includes contacts with no conversation at all', async () => {
    const tables = baseTables();
    tables.contacts.push({
      id: 'c5',
      account_id: 'a1',
      phone: '+555',
      name: 'Five',
    });
    const db = createFakeDb(tables);
    const contacts = await resolveSegmentContacts(
      db,
      'a1',
      [{ kind: 'inactive_days', days: 7 }],
      NOW
    );
    expect(contacts.map((c) => c.id)).toEqual(['c2', 'c3', 'c5']);
  });

  it('falls back to updated_at when last_inbound_at is missing', async () => {
    const db = createFakeDb(baseTables(), {
      missingColumns: new Set(['last_inbound_at']),
    });
    const contacts = await resolveSegmentContacts(
      db,
      'a1',
      [{ kind: 'inactive_days', days: 30 }],
      NOW
    );
    // Fallback proxy: c3 updated 2026-12-07 (recent, active), c2 old.
    expect(contacts.map((c) => c.id)).toEqual(['c2']);
  });

  it('rules AND-combine', async () => {
    const db = createFakeDb(baseTables());
    const contacts = await resolveSegmentContacts(
      db,
      'a1',
      [{ kind: 'tag', tag_id: 't-vip' }, { kind: 'no_orders' }],
      NOW
    );
    expect(contacts.map((c) => c.id)).toEqual(['c3']);
  });

  it('missing orders table: service_buyers matches nobody, no_orders matches everybody', async () => {
    const db = createFakeDb(baseTables(), {
      missingTables: new Set(['orders']),
    });
    const buyers = await resolveSegmentContacts(
      db,
      'a1',
      [{ kind: 'service_buyers', service_name: 'TikTok' }],
      NOW
    );
    expect(buyers).toEqual([]);
    const never = await resolveSegmentContacts(
      db,
      'a1',
      [{ kind: 'no_orders' }],
      NOW
    );
    expect(never.map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);
  });

  it('an early empty intersection short-circuits without extra queries', async () => {
    const db = createFakeDb(baseTables());
    const contacts = await resolveSegmentContacts(
      db,
      'a1',
      [
        { kind: 'tag', tag_id: 't-nonexistent' },
        { kind: 'service_buyers', service_name: 'TikTok' },
      ],
      NOW
    );
    expect(contacts).toEqual([]);
  });
});
