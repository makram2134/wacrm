import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { mergeContacts } from './merge';

type Row = Record<string, unknown>;

interface FakeDbOptions {
  missingTables?: Set<string>;
  /** Columns that error as missing (42703) when selected or updated. */
  missingColumns?: Set<string>;
}

/**
 * In-memory PostgREST stand-in with real mutation semantics:
 * update/delete/insert apply to the in-memory tables, so the test
 * can assert the duplicate is gone and the history moved.
 */
function createFakeDb(
  tables: Record<string, Row[]>,
  options: FakeDbOptions = {}
): SupabaseClient {
  const db = {
    from(table: string) {
      const filters: ((row: Row) => boolean)[] = [];
      let cols = '*';
      let patch: Row | null = null;
      let mode: 'select' | 'update' | 'delete' = 'select';

      const missingTable = options.missingTables?.has(table);
      const tableError = () =>
        missingTable
          ? { message: `relation "public.${table}" does not exist`, code: '42P01' }
          : null;

      function missingColumnError(): { message: string; code: string } | null {
        for (const col of options.missingColumns ?? []) {
          if (cols.includes(col)) {
            return { message: `column ${table}.${col} does not exist`, code: '42703' };
          }
          if (patch && col in patch) {
            return { message: `column ${table}.${col} does not exist`, code: '42703' };
          }
        }
        return null;
      }

      function run(): { data: Row[] | null; error: { message: string; code?: string } | null } {
        const tErr = tableError();
        if (tErr) return { data: null, error: tErr };
        const cErr = missingColumnError();
        if (cErr) return { data: null, error: cErr };
        const store = (tables[table] ??= []);
        const matched = store.filter((row) => filters.every((fn) => fn(row)));
        if (mode === 'update' && patch) {
          for (const row of matched) Object.assign(row, patch);
          return { data: matched, error: null };
        }
        if (mode === 'delete') {
          tables[table] = store.filter((row) => !filters.every((fn) => fn(row)));
          return { data: matched, error: null };
        }
        return { data: matched, error: null };
      }

      const builder: Record<string, unknown> = {
        select(columns = '*') {
          cols = columns;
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
        update(nextPatch: Row) {
          mode = 'update';
          patch = nextPatch;
          return builder;
        },
        delete() {
          mode = 'delete';
          return builder;
        },
        insert(rows: Row[]) {
          const tErr = tableError();
          if (tErr) return Promise.resolve({ data: null, error: tErr });
          const store = (tables[table] ??= []);
          store.push(...rows.map((r) => ({ ...r })));
          return Promise.resolve({ data: rows, error: null });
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

function baseTables(): Record<string, Row[]> {
  return {
    contacts: [
      { id: 'c1', account_id: 'a1', name: 'Ali', email: null, company: 'ACME', is_vip: false },
      { id: 'c2', account_id: 'a1', name: 'Ali Hasnain', email: 'ali@example.com', company: null, is_vip: true },
      { id: 'c3', account_id: 'a2', name: 'Other account', email: null, company: null, is_vip: false },
    ],
    conversations: [
      { id: 'conv1', account_id: 'a1', contact_id: 'c2' },
      { id: 'conv2', account_id: 'a1', contact_id: 'c1' },
    ],
    orders: [
      { id: 'o1', account_id: 'a1', contact_id: 'c2', status: 'delivered' },
      { id: 'o2', account_id: 'a1', contact_id: 'c2', status: 'order_placed' },
    ],
    follow_ups: [{ id: 'f1', account_id: 'a1', contact_id: 'c2' }],
    appointments: [{ id: 'ap1', account_id: 'a1', contact_id: 'c2' }],
    order_drafts: [],
    support_tickets: [{ id: 'st1', account_id: 'a1', contact_id: 'c2' }],
    order_feedback: [],
    contact_custom_field_values: [
      { account_id: 'a1', contact_id: 'c1', field_key: 'city', field_value: 'Lahore' },
      { account_id: 'a1', contact_id: 'c2', field_key: 'city', field_value: 'Karachi' },
      { account_id: 'a1', contact_id: 'c2', field_key: 'notes', field_value: 'prefers WhatsApp' },
    ],
  };
}

describe('mergeContacts', () => {
  it('re-points history, keeps the survivor’s custom-field value on a clash, inherits VIP + fills blanks, then deletes the duplicate', async () => {
    const tables = baseTables();
    const db = createFakeDb(tables);
    const summary = await mergeContacts(db, 'a1', 'c1', 'c2');

    expect(summary.survivorId).toBe('c1');
    expect(summary.duplicateId).toBe('c2');
    expect(summary.repointed.conversations).toBe(1);
    expect(summary.repointed.orders).toBe(2);
    expect(summary.repointed.follow_ups).toBe(1);
    expect(summary.repointed.appointments).toBe(1);
    expect(summary.repointed.support_tickets).toBe(1);
    expect(summary.repointed['contact_custom_field_values']).toBe(1); // only `notes` moved
    expect(summary.customFieldsSkipped).toEqual(['city']); // survivor's Lahore wins
    expect(summary.vipInherited).toBe(true);
    expect(summary.skippedTables).toEqual([]);

    // History now points at the survivor…
    expect(tables.conversations.every((c) => c.contact_id !== 'c2')).toBe(true);
    expect(tables.orders.every((o) => o.contact_id !== 'c2')).toBe(true);
    // …the duplicate row is gone…
    expect(tables.contacts.map((c) => c.id)).toEqual(['c1', 'c3']);
    // …and the survivor kept its name, gained the email, and is VIP.
    const survivor = tables.contacts.find((c) => c.id === 'c1');
    expect(survivor?.name).toBe('Ali');
    expect(survivor?.email).toBe('ali@example.com');
    expect(survivor?.company).toBe('ACME');
    expect(survivor?.is_vip).toBe(true);
    // Custom fields: survivor city stays Lahore, notes moved over.
    const fields = tables.contact_custom_field_values.filter((r) => r.contact_id === 'c1');
    expect(fields).toHaveLength(2);
    expect(fields.find((r) => r.field_key === 'city')?.field_value).toBe('Lahore');
    expect(fields.find((r) => r.field_key === 'notes')?.field_value).toBe('prefers WhatsApp');
  });

  it('tolerates missing 077 tables — the merge still completes and reports them', async () => {
    const tables = baseTables();
    const db = createFakeDb(tables, {
      missingTables: new Set(['appointments', 'order_drafts', 'support_tickets', 'order_feedback', 'contact_custom_field_values']),
    });
    const summary = await mergeContacts(db, 'a1', 'c1', 'c2');
    expect(summary.skippedTables).toEqual([
      'appointments',
      'order_drafts',
      'support_tickets',
      'order_feedback',
      'contact_custom_field_values',
    ]);
    expect(summary.repointed.conversations).toBe(1);
    expect(summary.repointed.orders).toBe(2);
    expect(tables.contacts.map((c) => c.id)).toEqual(['c1', 'c3']);
  });

  it('rejects merging a contact into itself and missing contacts', async () => {
    const db = createFakeDb(baseTables());
    await expect(mergeContacts(db, 'a1', 'c1', 'c1')).rejects.toThrow('cannot be merged into itself');
    await expect(mergeContacts(db, 'a1', 'c1', 'nope')).rejects.toThrow('duplicate contact not found');
    await expect(mergeContacts(db, 'a1', 'nope', 'c2')).rejects.toThrow('surviving contact not found');
  });

  it('refuses a duplicate from another account', async () => {
    const db = createFakeDb(baseTables());
    await expect(mergeContacts(db, 'a1', 'c1', 'c3')).rejects.toThrow('duplicate contact not found');
  });

  it('still merges when the is_vip column is missing (VIP inheritance is dropped, not fatal)', async () => {
    const tables = baseTables();
    // Without the is_vip column the duplicate's VIP flag cannot be
    // read or written — the merge must still complete and fill the
    // survivor's blank email.
    const db = createFakeDb(tables, { missingColumns: new Set(['is_vip']) });
    const summary = await mergeContacts(db, 'a1', 'c1', 'c2');
    expect(summary.vipInherited).toBe(false);
    expect(tables.contacts.find((c) => c.id === 'c1')?.email).toBe('ali@example.com');
    expect(tables.contacts.map((c) => c.id)).toEqual(['c1', 'c3']);
  });
});
