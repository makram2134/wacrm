/**
 * Custom fields (Phase 4, feature 8) — free-form extra fields per
 * contact (e.g. city, preferred service), stored in
 * `contact_custom_field_values` (migration 077) as key/value rows.
 *
 * This is deliberately separate from the older definition-based
 * `contact_custom_values` table (tied to `custom_fields` rows the
 * owner defines in Settings): these fields need no definition
 * first — an agent types any key in the contact panel and it is
 * saved. Keys are normalised to lowercase snake_case; an empty
 * value clears the field.
 *
 * A missing table (migration 077 not applied) reads as "no fields"
 * on GET and is reported as unavailable on POST, never a 500.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingTableError } from '@/lib/sales/db';

export interface CustomFieldEntry {
  key: string;
  value: string;
}

export type ValidateCustomFieldsResult =
  | { ok: true; entries: CustomFieldEntry[] }
  | { ok: false; errors: string[] };

const KEY_RE = /^[a-z][a-z0-9_]*$/;
export const MAX_FIELD_KEY_LENGTH = 64;
export const MAX_FIELD_VALUE_LENGTH = 500;
export const MAX_FIELDS_PER_CONTACT = 50;

/**
 * Normalise a raw key to lowercase snake_case (spaces/hyphens →
 * underscores, other characters dropped). Returns null when
 * nothing usable remains.
 */
export function normalizeFieldKey(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, MAX_FIELD_KEY_LENGTH);
  if (!cleaned || !KEY_RE.test(cleaned)) return null;
  return cleaned;
}

/**
 * Validate a POST body. Accepts `{ fields: { key: value } }` —
 * values must be strings; an empty (blank) value clears that field.
 * Duplicate keys after normalisation are an error, so
 * `{ "City": "x", "city": "y" }` cannot silently drop one value.
 */
export function validateCustomFieldEntries(
  body: unknown
): ValidateCustomFieldsResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, errors: ['body must be a JSON object'] };
  }
  const raw = (body as Record<string, unknown>).fields;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['fields must be an object of key/value pairs'] };
  }

  const errors: string[] = [];
  const entries: CustomFieldEntry[] = [];
  const seen = new Set<string>();

  for (const [rawKey, rawValue] of Object.entries(raw)) {
    const key = normalizeFieldKey(rawKey);
    if (!key) {
      errors.push(`"${rawKey}" is not a valid field name`);
      continue;
    }
    if (seen.has(key)) {
      errors.push(`duplicate field "${key}"`);
      continue;
    }
    seen.add(key);
    if (typeof rawValue !== 'string') {
      errors.push(`field "${key}" must be a string`);
      continue;
    }
    const value = rawValue.trim();
    if (value.length > MAX_FIELD_VALUE_LENGTH) {
      errors.push(
        `field "${key}" is longer than ${MAX_FIELD_VALUE_LENGTH} characters`
      );
      continue;
    }
    entries.push({ key, value });
  }

  if (entries.length > MAX_FIELDS_PER_CONTACT) {
    errors.push(`at most ${MAX_FIELDS_PER_CONTACT} fields per contact`);
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, entries };
}

export interface CustomFieldRow {
  field_key: string;
  field_value: string;
}

/** All stored fields for a contact, as a plain object. */
export async function fetchCustomFieldValues(
  db: SupabaseClient,
  accountId: string,
  contactId: string
): Promise<Record<string, string>> {
  let rows: CustomFieldRow[];
  try {
    const { data, error } = await db
      .from('contact_custom_field_values')
      .select('field_key, field_value')
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .order('field_key');
    if (error) throw error;
    rows = (data ?? []) as CustomFieldRow[];
  } catch (err) {
    // No table yet (pre-077): no fields, never a 500.
    if (isMissingTableError(err)) return {};
    throw err;
  }
  const values: Record<string, string> = {};
  for (const row of rows) values[row.field_key] = row.field_value;
  return values;
}

/**
 * Save a validated batch: non-empty values are upserted on
 * (account_id, contact_id, field_key); blank values delete the row.
 * Returns the contact's full field map afterwards.
 */
export async function saveCustomFieldValues(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  entries: CustomFieldEntry[]
): Promise<Record<string, string>> {
  const upserts = entries.filter((entry) => entry.value !== '');
  const clears = entries
    .filter((entry) => entry.value === '')
    .map((entry) => entry.key);

  try {
    if (upserts.length > 0) {
      const { error } = await db
        .from('contact_custom_field_values')
        .upsert(
          upserts.map((entry) => ({
            account_id: accountId,
            contact_id: contactId,
            field_key: entry.key,
            field_value: entry.value,
          })),
          { onConflict: 'account_id,contact_id,field_key' }
        );
      if (error) throw error;
    }
    if (clears.length > 0) {
      const { error } = await db
        .from('contact_custom_field_values')
        .delete()
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .in('field_key', clears);
      if (error) throw error;
    }
  } catch (err) {
    if (isMissingTableError(err)) {
      throw new Error(
        'custom fields are not available yet (migration 077 has not been applied)'
      );
    }
    throw err;
  }

  return fetchCustomFieldValues(db, accountId, contactId);
}
