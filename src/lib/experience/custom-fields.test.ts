import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  fetchCustomFieldValues,
  normalizeFieldKey,
  saveCustomFieldValues,
  validateCustomFieldEntries,
} from './custom-fields';

type Row = Record<string, unknown>;

/** In-memory PostgREST stand-in with upsert/delete for the values table. */
function createFakeDb(
  tables: Record<string, Row[]>,
  options: { missingTables?: Set<string> } = {}
): SupabaseClient {
  const db = {
    from(table: string) {
      const filters: ((row: Row) => boolean)[] = [];
      let orderBy: string | null = null;

      const missing = options.missingTables?.has(table);
      const missingError = {
        message: `relation "public.${table}" does not exist`,
        code: '42P01',
      };

      function run(): { data: Row[] | null; error: { message: string; code?: string } | null } {
        if (missing) return { data: null, error: missingError };
        let rows = (tables[table] ?? []).filter((row) => filters.every((fn) => fn(row)));
        if (orderBy) {
          rows = [...rows].sort((a, b) => String(a[orderBy as string]).localeCompare(String(b[orderBy as string])));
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
        in(col: string, values: readonly unknown[]) {
          const allowed = new Set(values);
          filters.push((row) => allowed.has(row[col]));
          return builder;
        },
        order(col: string) {
          orderBy = col;
          return builder;
        },
        upsert(rows: Row[]) {
          if (missing) return Promise.resolve({ data: null, error: missingError });
          const store = (tables[table] ??= []);
          for (const row of rows) {
            const existing = store.find(
              (r) =>
                r.account_id === row.account_id &&
                r.contact_id === row.contact_id &&
                r.field_key === row.field_key
            );
            if (existing) Object.assign(existing, row);
            else store.push({ ...row });
          }
          return Promise.resolve({ data: rows, error: null });
        },
        delete() {
          const builderRef = builder;
          // Chainable like the real client: filters accumulate, the
          // deletion applies when the builder is awaited.
          const deleteBuilder: Record<string, unknown> = {
            eq(col: string, value: unknown) {
              filters.push((row) => row[col] === value);
              return deleteBuilder;
            },
            in(col: string, values: readonly unknown[]) {
              const allowed = new Set(values);
              filters.push((row) => allowed.has(row[col]));
              return deleteBuilder;
            },
            then<R>(resolve: (result: unknown) => R) {
              if (missing) {
                return Promise.resolve(resolve({ data: null, error: missingError }));
              }
              const store = tables[table] ?? [];
              const removed = store.filter((row) => filters.every((fn) => fn(row)));
              tables[table] = store.filter((row) => !filters.every((fn) => fn(row)));
              return Promise.resolve(resolve({ data: removed, error: null }));
            },
          };
          void builderRef;
          return deleteBuilder;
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

describe('normalizeFieldKey', () => {
  it('lowercases, turns spaces/hyphens into underscores, drops junk', () => {
    expect(normalizeFieldKey('Preferred Service')).toBe('preferred_service');
    expect(normalizeFieldKey('  city-name ')).toBe('city_name');
    expect(normalizeFieldKey('CITY!!')).toBe('city');
    expect(normalizeFieldKey('a__b')).toBe('a_b');
  });

  it('rejects keys that cannot start with a letter or are empty', () => {
    expect(normalizeFieldKey('123abc')).toBeNull();
    expect(normalizeFieldKey('!!!')).toBeNull();
    expect(normalizeFieldKey('')).toBeNull();
  });
});

describe('validateCustomFieldEntries', () => {
  it('accepts a plain fields object and trims values', () => {
    const result = validateCustomFieldEntries({ fields: { City: '  Lahore ', preferred_service: 'TikTok Likes' } });
    expect(result).toEqual({
      ok: true,
      entries: [
        { key: 'city', value: 'Lahore' },
        { key: 'preferred_service', value: 'TikTok Likes' },
      ],
    });
  });

  it('accepts a blank value (clear) and rejects non-strings, bad keys, duplicates', () => {
    expect(validateCustomFieldEntries({ fields: { city: '' } })).toEqual({
      ok: true,
      entries: [{ key: 'city', value: '' }],
    });
    const bad = validateCustomFieldEntries({
      fields: { City: 'x', city: 'y', '!!!': 'z', age: 3 },
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors).toContain('duplicate field "city"');
      expect(bad.errors).toContain('"!!!" is not a valid field name');
      expect(bad.errors).toContain('field "age" must be a string');
    }
  });

  it('rejects a non-object body and a non-object fields value', () => {
    expect(validateCustomFieldEntries(null).ok).toBe(false);
    expect(validateCustomFieldEntries({ fields: 'city' }).ok).toBe(false);
    expect(validateCustomFieldEntries({}).ok).toBe(false);
  });
});

function baseTables(): Record<string, Row[]> {
  return {
    contact_custom_field_values: [
      { account_id: 'a1', contact_id: 'c1', field_key: 'city', field_value: 'Lahore' },
      { account_id: 'a1', contact_id: 'c1', field_key: 'preferred_service', field_value: 'TikTok Likes' },
    ],
  };
}

describe('fetchCustomFieldValues / saveCustomFieldValues', () => {
  it('reads a contact’s fields as a plain object', async () => {
    const db = createFakeDb(baseTables());
    await expect(fetchCustomFieldValues(db, 'a1', 'c1')).resolves.toEqual({
      city: 'Lahore',
      preferred_service: 'TikTok Likes',
    });
  });

  it('reads a missing table as no fields, never a 500', async () => {
    const db = createFakeDb(baseTables(), { missingTables: new Set(['contact_custom_field_values']) });
    await expect(fetchCustomFieldValues(db, 'a1', 'c1')).resolves.toEqual({});
  });

  it('upserts new values and clears blank ones, then returns the full map', async () => {
    const tables = baseTables();
    const db = createFakeDb(tables);
    const saved = await saveCustomFieldValues(db, 'a1', 'c1', [
      { key: 'city', value: 'Karachi' },
      { key: 'preferred_service', value: '' },
      { key: 'notes', value: 'VIP referral' },
    ]);
    expect(saved).toEqual({ city: 'Karachi', notes: 'VIP referral' });
    expect(tables.contact_custom_field_values).toHaveLength(2);
  });

  it('throws a clear unavailable error when the table is missing on save', async () => {
    const db = createFakeDb(baseTables(), { missingTables: new Set(['contact_custom_field_values']) });
    await expect(
      saveCustomFieldValues(db, 'a1', 'c1', [{ key: 'city', value: 'Lahore' }])
    ).rejects.toThrow('not available yet');
  });
});
