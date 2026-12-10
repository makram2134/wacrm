import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  computeNextRun,
  runDueRecurringBroadcasts,
  validateRecurringBroadcast,
} from './recurring';

type Row = Record<string, unknown>;

interface FakeDbOptions {
  missingTables?: Set<string>;
}

/**
 * In-memory PostgREST stand-in with mutation support (insert/update),
 * for the recurring runner. Select chains resolve `{ data, error }`
 * on await; `single()` resolves the first matching row.
 */
function createFakeDb(
  tables: Record<string, Row[]>,
  options: FakeDbOptions = {}
): { db: SupabaseClient; tables: Record<string, Row[]> } {
  const db = {
    from(table: string) {
      const filters: ((row: Row) => boolean)[] = [];
      let orderBy: string | null = null;
      let orderAsc = true;
      let pendingInsert: Row | null = null;
      let pendingUpdate: Row | null = null;

      function runSelect(): {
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
        lte(col: string, value: unknown) {
          filters.push((row) => String(row[col] ?? '') <= String(value));
          return builder;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          orderBy = col;
          orderAsc = opts?.ascending !== false;
          return builder;
        },
        range() {
          return builder;
        },
        insert(row: Row) {
          pendingInsert = { ...row };
          return builder;
        },
        update(patch: Row) {
          pendingUpdate = { ...patch };
          return builder;
        },
        single() {
          if (pendingInsert) {
            const row = {
              ...pendingInsert,
              id: `gen-${Math.random().toString(36).slice(2)}`,
            };
            (tables[table] ??= []).push(row);
            pendingInsert = null;
            return Promise.resolve({ data: row, error: null });
          }
          const { data, error } = runSelect();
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
          if (pendingInsert) {
            const row = {
              ...pendingInsert,
              id: `gen-${Math.random().toString(36).slice(2)}`,
            };
            (tables[table] ??= []).push(row);
            pendingInsert = null;
            return Promise.resolve(resolve({ data: [row], error: null }));
          }
          if (pendingUpdate) {
            const { data, error } = runSelect();
            if (!error) {
              for (const row of data ?? []) Object.assign(row, pendingUpdate);
            }
            pendingUpdate = null;
            return Promise.resolve(resolve({ data, error }));
          }
          return Promise.resolve(resolve(runSelect()));
        },
      };
      return builder;
    },
  };
  return { db: db as unknown as SupabaseClient, tables };
}

/** Wall-clock parts of a Date in Asia/Karachi. */
function karachiParts(date: Date): {
  weekday: number;
  hour: number;
  minute: number;
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Karachi',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(
    get('weekday')
  );
  return { weekday, hour: Number(get('hour')), minute: Number(get('minute')) };
}

describe('computeNextRun', () => {
  // Tue 2026-12-08 12:00 UTC == 17:00 PKT.
  const TUESDAY_17_PKT = new Date('2026-12-08T12:00:00.000Z');

  it('picks the coming Friday at 18:00 PKT (13:00 UTC)', () => {
    expect(computeNextRun(5, '18:00', 'Asia/Karachi', TUESDAY_17_PKT)).toEqual(
      new Date('2026-12-11T13:00:00.000Z')
    );
  });

  it('same-day future time stays today', () => {
    expect(computeNextRun(2, '18:00', 'Asia/Karachi', TUESDAY_17_PKT)).toEqual(
      new Date('2026-12-08T13:00:00.000Z')
    );
  });

  it('same-day past time rolls to next week', () => {
    expect(computeNextRun(2, '16:00', 'Asia/Karachi', TUESDAY_17_PKT)).toEqual(
      new Date('2026-12-15T11:00:00.000Z')
    );
  });

  it('an exact match rolls to next week (strictly after from)', () => {
    const friday1800 = new Date('2026-12-11T13:00:00.000Z');
    expect(computeNextRun(5, '18:00', 'Asia/Karachi', friday1800)).toEqual(
      new Date('2026-12-18T13:00:00.000Z')
    );
  });

  it('Sunday is weekday 0', () => {
    expect(computeNextRun(0, '09:30', 'Asia/Karachi', TUESDAY_17_PKT)).toEqual(
      new Date('2026-12-13T04:30:00.000Z')
    );
  });

  it('crosses a month boundary', () => {
    // Tue 2026-12-29 17:00 PKT; next Friday is 2027-01-01.
    expect(
      computeNextRun(
        5,
        '18:00',
        'Asia/Karachi',
        new Date('2026-12-29T12:00:00.000Z')
      )
    ).toEqual(new Date('2027-01-01T13:00:00.000Z'));
  });

  it('respects a non-PKT timezone (UTC)', () => {
    expect(computeNextRun(2, '18:00', 'UTC', TUESDAY_17_PKT)).toEqual(
      new Date('2026-12-08T18:00:00.000Z')
    );
  });
});

describe('validateRecurringBroadcast', () => {
  const valid = {
    name: 'Friday Offer',
    template_name: 'friday_offer',
    weekday: 5,
    time_of_day: '18:00',
  };

  it('accepts a minimal valid payload with defaults', () => {
    expect(validateRecurringBroadcast(valid)).toEqual({
      ok: true,
      value: {
        name: 'Friday Offer',
        segment_id: null,
        audience_filter: null,
        template_name: 'friday_offer',
        template_language: 'en_US',
        template_variables: null,
        weekday: 5,
        time_of_day: '18:00',
        timezone: 'Asia/Karachi',
        is_active: true,
      },
    });
  });

  it('accepts numeric strings for weekday', () => {
    const result = validateRecurringBroadcast({ ...valid, weekday: '5' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.weekday).toBe(5);
  });

  it('rejects missing name/template, bad weekday, bad time, bad timezone', () => {
    const result = validateRecurringBroadcast({
      name: '  ',
      template_name: '',
      weekday: 7,
      time_of_day: '25:00',
      timezone: 'Mars/Olympus',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain('name is required');
      expect(result.errors).toContain('template_name is required');
      expect(result.errors).toContain(
        'weekday must be a whole number from 0 (Sunday) to 6 (Saturday)'
      );
      expect(result.errors).toContain('time_of_day must be HH:MM (24-hour)');
      expect(result.errors).toContain(
        'timezone is not a valid IANA timezone: Mars/Olympus'
      );
    }
  });

  it('rejects a non-boolean is_active and a 9:00 time', () => {
    const result = validateRecurringBroadcast({
      ...valid,
      time_of_day: '9:00',
      is_active: 'yes',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain('time_of_day must be HH:MM (24-hour)');
      expect(result.errors).toContain('is_active must be a boolean');
    }
  });

  it('merges a partial update over the current row', () => {
    const result = validateRecurringBroadcast(
      { time_of_day: '20:30' },
      {
        name: 'Friday Offer',
        template_name: 'friday_offer',
        template_language: 'en_US',
        weekday: 5,
        time_of_day: '18:00',
        timezone: 'Asia/Karachi',
        is_active: true,
      }
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.time_of_day).toBe('20:30');
      expect(result.value.name).toBe('Friday Offer');
    }
  });
});

describe('runDueRecurringBroadcasts', () => {
  function tablesWithRows(): Record<string, Row[]> {
    return {
      recurring_broadcasts: [
        {
          id: 'r-approved',
          account_id: 'a1',
          name: 'Friday Offer',
          segment_id: 'seg-1',
          audience_filter: null,
          template_name: 'friday_offer',
          template_language: 'en_US',
          template_variables: { '1': { type: 'static', value: '50%' } },
          weekday: 5,
          time_of_day: '18:00',
          timezone: 'Asia/Karachi',
          next_run_at: '2020-01-01T00:00:00.000Z',
          last_run_at: null,
          is_active: true,
        },
        {
          id: 'r-pending',
          account_id: 'a1',
          name: 'Pending Offer',
          segment_id: null,
          audience_filter: { type: 'all' },
          template_name: 'pending_offer',
          template_language: 'en_US',
          template_variables: null,
          weekday: 5,
          time_of_day: '18:00',
          timezone: 'Asia/Karachi',
          next_run_at: '2020-01-01T00:00:00.000Z',
          last_run_at: null,
          is_active: true,
        },
        {
          id: 'r-missing-template',
          account_id: 'a1',
          name: 'Ghost Offer',
          segment_id: null,
          audience_filter: null,
          template_name: 'no_such_template',
          template_language: 'en_US',
          template_variables: null,
          weekday: 5,
          time_of_day: '18:00',
          timezone: 'Asia/Karachi',
          next_run_at: '2020-01-01T00:00:00.000Z',
          last_run_at: null,
          is_active: true,
        },
        {
          id: 'r-malformed',
          account_id: 'a1',
          name: 'Broken Offer',
          segment_id: null,
          audience_filter: null,
          template_name: 'broken_offer',
          template_language: 'en_US',
          template_variables: null,
          weekday: 5,
          time_of_day: '18:00',
          timezone: 'Asia/Karachi',
          next_run_at: '2020-01-01T00:00:00.000Z',
          last_run_at: null,
          is_active: true,
        },
        {
          id: 'r-inactive',
          account_id: 'a1',
          name: 'Paused Offer',
          segment_id: null,
          audience_filter: null,
          template_name: 'friday_offer',
          template_language: 'en_US',
          template_variables: null,
          weekday: 5,
          time_of_day: '18:00',
          timezone: 'Asia/Karachi',
          next_run_at: '2020-01-01T00:00:00.000Z',
          last_run_at: null,
          is_active: false,
        },
        {
          id: 'r-future',
          account_id: 'a1',
          name: 'Future Offer',
          segment_id: null,
          audience_filter: null,
          template_name: 'friday_offer',
          template_language: 'en_US',
          template_variables: null,
          weekday: 5,
          time_of_day: '18:00',
          timezone: 'Asia/Karachi',
          next_run_at: '2999-01-01T00:00:00.000Z',
          last_run_at: null,
          is_active: true,
        },
      ],
      message_templates: [
        {
          id: 't1',
          user_id: 'u1',
          account_id: 'a1',
          name: 'friday_offer',
          language: 'en_US',
          body_text: 'Friday deal {{1}} off!',
          status: 'APPROVED',
        },
        {
          id: 't2',
          user_id: 'u1',
          account_id: 'a1',
          name: 'pending_offer',
          language: 'en_US',
          body_text: 'Pending deal',
          status: 'PENDING',
        },
        {
          id: 't3',
          user_id: 'u1',
          account_id: 'a1',
          name: 'broken_offer',
          language: 'en_US',
          // No body_text: malformed row.
          status: 'APPROVED',
        },
      ],
      accounts: [{ id: 'a1', owner_user_id: 'u-owner' }],
      broadcasts: [],
    };
  }

  it('creates a scheduled broadcast for the approved row, skips the rest, advances all due rows', async () => {
    const before = new Date().toISOString();
    const { db, tables } = createFakeDb(tablesWithRows());
    const summary = await runDueRecurringBroadcasts(db);

    expect(summary.processed).toBe(4);
    expect(summary.created).toBe(1);
    expect(summary.skipped.map((s) => s.id).sort()).toEqual([
      'r-malformed',
      'r-missing-template',
      'r-pending',
    ]);
    expect(summary.skipped.find((s) => s.id === 'r-pending')?.reason).toContain(
      'PENDING'
    );
    expect(
      summary.skipped.find((s) => s.id === 'r-missing-template')?.reason
    ).toContain('not found');
    expect(
      summary.skipped.find((s) => s.id === 'r-malformed')?.reason
    ).toContain('malformed');

    // One broadcast, scheduled, segment audience wins, owner as user.
    expect(tables.broadcasts).toHaveLength(1);
    const created = tables.broadcasts[0] as Row;
    expect(created.status).toBe('scheduled');
    expect(created.account_id).toBe('a1');
    expect(created.user_id).toBe('u-owner');
    expect(created.template_name).toBe('friday_offer');
    expect(created.template_language).toBe('en_US');
    expect(created.audience_filter).toEqual({
      type: 'segment',
      segmentId: 'seg-1',
    });
    expect(String(created.name)).toMatch(/^Friday Offer — \d{4}-\d{2}-\d{2}$/);
    expect(created.scheduled_at).toBeTruthy();

    // Every due row advanced past now, stamped last_run_at; the
    // inactive and future rows untouched.
    for (const id of [
      'r-approved',
      'r-pending',
      'r-missing-template',
      'r-malformed',
    ]) {
      const row = tables.recurring_broadcasts.find((r) => r.id === id) as Row;
      expect(String(row.next_run_at) > before).toBe(true);
      expect(karachiParts(new Date(String(row.next_run_at)))).toEqual({
        weekday: 5,
        hour: 18,
        minute: 0,
      });
      expect(row.last_run_at).toBeTruthy();
    }
    const inactive = tables.recurring_broadcasts.find(
      (r) => r.id === 'r-inactive'
    ) as Row;
    expect(inactive.next_run_at).toBe('2020-01-01T00:00:00.000Z');
    expect(inactive.last_run_at).toBeNull();
    const future = tables.recurring_broadcasts.find(
      (r) => r.id === 'r-future'
    ) as Row;
    expect(future.next_run_at).toBe('2999-01-01T00:00:00.000Z');
  });

  it('uses the row audience_filter (or all) when no segment is set', async () => {
    const tables = tablesWithRows();
    // Only the pending row is due-approved now: flip it to approved and
    // give it no segment so its audience_filter is used.
    const pending = tables.recurring_broadcasts.find(
      (r) => r.id === 'r-pending'
    ) as Row;
    pending.template_name = 'friday_offer';
    const approved = tables.recurring_broadcasts.find(
      (r) => r.id === 'r-approved'
    ) as Row;
    approved.next_run_at = '2999-01-01T00:00:00.000Z';
    const missing = tables.recurring_broadcasts.find(
      (r) => r.id === 'r-missing-template'
    ) as Row;
    missing.next_run_at = '2999-01-01T00:00:00.000Z';
    const malformed = tables.recurring_broadcasts.find(
      (r) => r.id === 'r-malformed'
    ) as Row;
    malformed.next_run_at = '2999-01-01T00:00:00.000Z';
    const { db } = createFakeDb(tables);
    const summary = await runDueRecurringBroadcasts(db);
    expect(summary).toEqual({ processed: 1, created: 1, skipped: [] });
    expect((tables.broadcasts[0] as Row).audience_filter).toEqual({
      type: 'all',
    });
  });

  it('skips with a reason when the account row is missing', async () => {
    const tables = tablesWithRows();
    tables.accounts = [];
    // Only the approved row due.
    for (const row of tables.recurring_broadcasts) {
      if (row.id !== 'r-approved') row.next_run_at = '2999-01-01T00:00:00.000Z';
    }
    const { db } = createFakeDb(tables);
    const summary = await runDueRecurringBroadcasts(db);
    expect(summary.processed).toBe(1);
    expect(summary.created).toBe(0);
    expect(summary.skipped).toHaveLength(1);
    expect(summary.skipped[0].reason).toContain('account');
    expect(tables.broadcasts).toHaveLength(0);
  });

  it('a missing recurring_broadcasts table is an empty run, never a throw', async () => {
    const { db } = createFakeDb(tablesWithRows(), {
      missingTables: new Set(['recurring_broadcasts']),
    });
    await expect(runDueRecurringBroadcasts(db)).resolves.toEqual({
      processed: 0,
      created: 0,
      skipped: [],
    });
  });

  it('materialises a due row whose template is synced as bare "en" (not "en_US")', async () => {
    const tables: Record<string, Row[]> = {
      recurring_broadcasts: [
        {
          id: 'r-en-lang',
          account_id: 'a1',
          name: 'Friday Offer (en)',
          segment_id: null,
          audience_filter: { type: 'all' },
          template_name: 'friday_offer',
          template_language: 'en_US',
          template_variables: null,
          weekday: 5,
          time_of_day: '18:00',
          timezone: 'Asia/Karachi',
          next_run_at: '2020-01-01T00:00:00.000Z',
          last_run_at: null,
          is_active: true,
        },
      ],
      message_templates: [
        {
          id: 't-en',
          user_id: 'u1',
          account_id: 'a1',
          name: 'friday_offer',
          // Synced from Meta as bare 'en'; the runner must still see
          // it as the APPROVED row for an 'en_US' schedule (#483).
          language: 'en',
          body_text: 'Friday deal!',
          status: 'APPROVED',
        },
      ],
      accounts: [{ id: 'a1', owner_user_id: 'u-owner' }],
      broadcasts: [],
    };
    const { db } = createFakeDb(tables);
    const summary = await runDueRecurringBroadcasts(db);
    expect(summary).toEqual({ processed: 1, created: 1, skipped: [] });
    expect(tables.broadcasts).toHaveLength(1);
    expect((tables.broadcasts[0] as Row).template_name).toBe('friday_offer');
  });
});

describe('prepared weekly promo schedule', () => {
  // The schedule documented in the goal evidence file
  // (sections-ai-recurring-weekly-promo.md): every Friday 18:00 PKT,
  // ah_vision_canva_pro, all contacts, inactive until the user
  // confirms. These tests lock the payload the parent will insert.
  const PREPARED = {
    name: 'Weekly Canva Pro Promo',
    template_name: 'ah_vision_canva_pro',
    template_language: 'en_US',
    weekday: 5,
    time_of_day: '18:00',
    timezone: 'Asia/Karachi',
    audience_filter: { type: 'all' },
    is_active: false,
  };

  it('validates as an inactive schedule with the chosen template', () => {
    const result = validateRecurringBroadcast(PREPARED);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.template_name).toBe('ah_vision_canva_pro');
      expect(result.value.template_language).toBe('en_US');
      expect(result.value.weekday).toBe(5);
      expect(result.value.time_of_day).toBe('18:00');
      expect(result.value.timezone).toBe('Asia/Karachi');
      expect(result.value.audience_filter).toEqual({ type: 'all' });
      expect(result.value.is_active).toBe(false);
    }
  });

  it('first runs Friday 2026-12-11 18:00 PKT', () => {
    // Thu 2026-12-10 09:03 PKT == 04:03:57 UTC; the next Friday
    // 18:00 PKT is 2026-12-11T13:00:00Z.
    expect(
      computeNextRun(
        5,
        '18:00',
        'Asia/Karachi',
        new Date('2026-12-10T04:03:57.000Z')
      )
    ).toEqual(new Date('2026-12-11T13:00:00.000Z'));
  });

  it('materialises into a scheduled broadcast once activated', async () => {
    const tables: Record<string, Row[]> = {
      recurring_broadcasts: [
        {
          id: 'r-prepared',
          account_id: 'a1',
          ...PREPARED,
          // The prepared payload is inactive; activation flips this.
          is_active: true,
          segment_id: null,
          template_variables: null,
          next_run_at: '2020-01-01T00:00:00.000Z',
          last_run_at: null,
        },
      ],
      message_templates: [
        {
          id: 't-canva',
          user_id: 'u1',
          account_id: 'a1',
          name: 'ah_vision_canva_pro',
          language: 'en_US',
          body_text:
            'Assalam-o-Alaikum! Canva Pro ab AH Vision Store par available hai.',
          status: 'APPROVED',
        },
      ],
      accounts: [{ id: 'a1', owner_user_id: 'u-owner' }],
      broadcasts: [],
    };
    const { db } = createFakeDb(tables);
    const summary = await runDueRecurringBroadcasts(db);
    expect(summary).toEqual({ processed: 1, created: 1, skipped: [] });
    const created = tables.broadcasts[0] as Row;
    expect(created.status).toBe('scheduled');
    expect(created.template_name).toBe('ah_vision_canva_pro');
    expect(created.audience_filter).toEqual({ type: 'all' });
    expect(String(created.name)).toMatch(/^Weekly Canva Pro Promo — /);
  });
});
