/**
 * Duplicate merge (Phase 4, feature 2) — fold a duplicate contact
 * into a surviving contact, keeping full history.
 *
 * The survivor keeps its own name/email/company unless a field is
 * blank, in which case the duplicate's value fills it; a VIP flag
 * on the duplicate is inherited when the survivor is not VIP.
 * Every history row pointing at the duplicate is re-pointed to the
 * survivor first, then the duplicate row is deleted.
 *
 * Re-pointed tables:
 *   conversations, orders, follow_ups, appointments, order_drafts,
 *   support_tickets, order_feedback — plain contact_id updates.
 *   contact_custom_field_values — re-pointed key by key: a key the
 *   survivor already has is NOT overwritten; the duplicate's value
 *   for that key is reported in `customFieldsSkipped` and dropped
 *   with the duplicate row.
 *
 * The appointments / order_drafts / support_tickets /
 * order_feedback / contact_custom_field_values tables land with
 * migration 077, which may not be applied yet: a missing table (or
 * a missing contact_id column) on any one table is skipped and
 * recorded in `skippedTables` — the merge still completes and the
 * caller can see exactly what did not move. Only a failure on the
 * contact rows themselves (or the final delete) aborts the merge.
 *
 * NOT re-pointed (out of scope for this feature — flagged, not
 * silently dropped): contact_tags, contact_notes, deals and the
 * definition-based contact_custom_values rows of the duplicate are
 * deleted with the contact row by FK cascade. If those matter for a
 * merge, they need their own re-pointing step before deleting.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingColumnError, isMissingTableError } from '@/lib/sales/db';

export interface MergeSummary {
  survivorId: string;
  duplicateId: string;
  /** Rows re-pointed per table (0 when the table had no rows). */
  repointed: Record<string, number>;
  /** Tables skipped because they do not exist yet (migration 077). */
  skippedTables: string[];
  /** Custom-field keys kept on the survivor (duplicate's dropped). */
  customFieldsSkipped: string[];
  /** True when the survivor inherited the duplicate's VIP flag. */
  vipInherited: boolean;
}

/** Tables re-pointed with a plain contact_id update. */
const REPOINT_TABLES = [
  'conversations',
  'orders',
  'follow_ups',
  'appointments',
  'order_drafts',
  'support_tickets',
  'order_feedback',
] as const;

interface ContactRow {
  id: string;
  name?: string | null;
  email?: string | null;
  company?: string | null;
  is_vip?: boolean | null;
}

function isMissingSchemaError(error: unknown): boolean {
  return isMissingTableError(error) || isMissingColumnError(error);
}

async function loadContact(
  db: SupabaseClient,
  accountId: string,
  contactId: string
): Promise<ContactRow | null> {
  const run = async (withVip: boolean) =>
    db
      .from('contacts')
      .select(withVip ? 'id, name, email, company, is_vip' : 'id, name, email, company')
      .eq('account_id', accountId)
      .eq('id', contactId)
      .maybeSingle();

  let result = await run(true);
  if (result.error && isMissingColumnError(result.error)) {
    // is_vip lands with migration 077 — read without it instead.
    result = await run(false);
  }
  if (result.error) {
    if (result.error.code === 'PGRST116') return null;
    throw new Error(result.error.message);
  }
  return (result.data ?? null) as ContactRow | null;
}

async function repointTable(
  db: SupabaseClient,
  table: string,
  survivorId: string,
  duplicateId: string
): Promise<{ moved: number; skipped: boolean }> {
  try {
    const { data, error } = await db
      .from(table)
      .update({ contact_id: survivorId })
      .eq('contact_id', duplicateId)
      .select('id');
    if (error) throw error;
    return { moved: (data ?? []).length, skipped: false };
  } catch (err) {
    if (isMissingSchemaError(err)) return { moved: 0, skipped: true };
    throw err;
  }
}

/**
 * Merge `duplicateId` into `survivorId` (both must belong to
 * `accountId`). Throws when the ids are equal, either contact is
 * missing / in another account, or the final delete fails.
 */
export async function mergeContacts(
  db: SupabaseClient,
  accountId: string,
  survivorId: string,
  duplicateId: string
): Promise<MergeSummary> {
  if (!survivorId || !duplicateId) {
    throw new Error('survivor and duplicate contact ids are required');
  }
  if (survivorId === duplicateId) {
    throw new Error('a contact cannot be merged into itself');
  }

  const [survivor, duplicate] = await Promise.all([
    loadContact(db, accountId, survivorId),
    loadContact(db, accountId, duplicateId),
  ]);
  if (!survivor) throw new Error('surviving contact not found');
  if (!duplicate) throw new Error('duplicate contact not found');

  const repointed: Record<string, number> = {};
  const skippedTables: string[] = [];

  for (const table of REPOINT_TABLES) {
    const { moved, skipped } = await repointTable(
      db,
      table,
      survivorId,
      duplicateId
    );
    repointed[table] = moved;
    if (skipped) skippedTables.push(table);
  }

  // Custom fields: move only keys the survivor does not already
  // have, so the survivor's values always win on a clash.
  let customFieldsSkipped: string[] = [];
  try {
    const { data: dupRows, error: dupError } = await db
      .from('contact_custom_field_values')
      .select('field_key, field_value')
      .eq('account_id', accountId)
      .eq('contact_id', duplicateId);
    if (dupError) throw dupError;
    const { data: survRows, error: survError } = await db
      .from('contact_custom_field_values')
      .select('field_key')
      .eq('account_id', accountId)
      .eq('contact_id', survivorId);
    if (survError) throw survError;

    const survivorKeys = new Set(
      ((survRows ?? []) as { field_key: string }[]).map((row) => row.field_key)
    );
    const toMove = ((dupRows ?? []) as { field_key: string; field_value: string }[]).filter(
      (row) => !survivorKeys.has(row.field_key)
    );
    customFieldsSkipped = ((dupRows ?? []) as { field_key: string }[])
      .filter((row) => survivorKeys.has(row.field_key))
      .map((row) => row.field_key);

    if (toMove.length > 0) {
      const { error } = await db
        .from('contact_custom_field_values')
        .update({ contact_id: survivorId })
        .eq('account_id', accountId)
        .eq('contact_id', duplicateId)
        .in(
          'field_key',
          toMove.map((row) => row.field_key)
        );
      if (error) throw error;
    }
    repointed['contact_custom_field_values'] = toMove.length;
  } catch (err) {
    if (isMissingSchemaError(err)) {
      skippedTables.push('contact_custom_field_values');
      repointed['contact_custom_field_values'] = 0;
    } else {
      throw err;
    }
  }

  // Fill blank survivor fields from the duplicate; inherit VIP.
  const patch: Record<string, unknown> = {};
  if (!survivor.name && duplicate.name) patch.name = duplicate.name;
  if (!survivor.email && duplicate.email) patch.email = duplicate.email;
  if (!survivor.company && duplicate.company) patch.company = duplicate.company;
  const vipInherited = duplicate.is_vip === true && survivor.is_vip !== true;
  if (vipInherited) patch.is_vip = true;
  let vipApplied = vipInherited;

  if (Object.keys(patch).length > 0) {
    try {
      const { error } = await db
        .from('contacts')
        .update(patch)
        .eq('account_id', accountId)
        .eq('id', survivorId);
      if (error) throw error;
    } catch (err) {
      // is_vip lands with migration 077: if the column is missing,
      // retry the fill without it — the merge must not fail over a
      // badge flag. Any other column error still aborts.
      if (
        isMissingColumnError(err) &&
        'is_vip' in patch &&
        Object.keys(patch).length > 1
      ) {
        const withoutVip = Object.fromEntries(
          Object.entries(patch).filter(([key]) => key !== 'is_vip')
        );
        const { error: retryError } = await db
          .from('contacts')
          .update(withoutVip)
          .eq('account_id', accountId)
          .eq('id', survivorId);
        if (retryError) throw new Error(retryError.message);
        vipApplied = false;
      } else if (isMissingColumnError(err) && Object.keys(patch).length === 1) {
        // The only patch was the VIP flag and the column is missing:
        // nothing else to fill — continue without it.
        vipApplied = false;
      } else {
        throw err instanceof Error ? err : new Error(String(err));
      }
    }
  }

  const { error: deleteError } = await db
    .from('contacts')
    .delete()
    .eq('account_id', accountId)
    .eq('id', duplicateId);
  if (deleteError) throw new Error(deleteError.message);

  return {
    survivorId,
    duplicateId,
    repointed,
    skippedTables,
    customFieldsSkipped,
    vipInherited: vipApplied,
  };
}
