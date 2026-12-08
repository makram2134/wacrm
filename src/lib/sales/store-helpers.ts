/**
 * Shared store helpers for the Phase 2 sales modules
 * (subscriptions, group buying, lucky draws, waitlist).
 *
 * These are thin Supabase wrappers with no business rules — the
 * feature modules decide what the answers mean. Every helper
 * tolerates the pre-migration state (missing table / columns)
 * the same way the follow-ups adapter does: reads fail open,
 * writes return null instead of throwing on a lost race.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { isMissingColumnError, isMissingTableError } from './db';

/** One sales follow-up row (migration 074 kind/message_text). */
export interface SalesFollowUpInsert {
  account_id: string;
  conversation_id: string;
  contact_id: string;
  service_name: string | null;
  kind: 'subscription_renewal' | 'waitlist_available' | 'group_buy_ready';
  message_text: string;
  /** When the reminder is due — the runner sends it then. */
  scheduled_for: string;
}

/**
 * Insert a sales follow-up. Returns null when the insert lost a
 * race to the partial unique index (one pending row per
 * conversation) or when the table/columns are unavailable — the
 * caller counts that as "skipped", never a crash. When the
 * kind/message_text columns do not exist yet (pre-074) it retries
 * without them so the reminder still lands as a plain row.
 */
export async function insertSalesFollowUp(
  db: SupabaseClient,
  row: SalesFollowUpInsert
): Promise<{ id: string } | null> {
  const first = await db
    .from('follow_ups')
    .insert({ ...row, status: 'pending' })
    .select('id')
    .single();
  if (!first.error && first.data) {
    return { id: (first.data as { id: string }).id };
  }
  if (first.error) {
    if ((first.error as { code?: string }).code === '23505') return null;
    if (!isMissingColumnError(first.error)) return null;
  }
  const second = await db
    .from('follow_ups')
    .insert({
      account_id: row.account_id,
      conversation_id: row.conversation_id,
      contact_id: row.contact_id,
      service_name: row.service_name,
      scheduled_for: row.scheduled_for,
      status: 'pending',
    })
    .select('id')
    .single();
  if (second.error || !second.data) return null;
  return { id: (second.data as { id: string }).id };
}

/**
 * True when a pending follow-up of this kind already exists for
 * the conversation. Fails open (false) on a read error — the
 * insert's unique index is the hard backstop either way.
 */
export async function hasPendingFollowUpOfKind(
  db: SupabaseClient,
  conversationId: string,
  kind: SalesFollowUpInsert['kind']
): Promise<boolean> {
  try {
    const { data, error } = await db
      .from('follow_ups')
      .select('id')
      .eq('conversation_id', conversationId)
      .eq('kind', kind)
      .eq('status', 'pending')
      .limit(1);
    if (error || !data) return false;
    return data.length > 0;
  } catch {
    return false;
  }
}

/**
 * The conversation a follow-up must be sent into. A contact with
 * no conversation yet cannot be reminded — callers skip them.
 * Fails open (null) on a read error.
 */
export async function findConversationId(
  db: SupabaseClient,
  accountId: string,
  contactId: string
): Promise<string | null> {
  try {
    const { data, error } = await db
      .from('conversations')
      .select('id')
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error || !data) return null;
    return (data as { id: string }).id;
  } catch {
    return null;
  }
}

/** Input for a generated promo code (see createSalesPromoCode). */
export interface SalesPromoCodeInput {
  account_id: string;
  discount_type: 'percent';
  discount_value: number;
  expires_at: string;
  max_uses: number;
  is_active: boolean;
}

/**
 * Insert a promo code. `regenerateCode` supplies a fresh code of
 * the same kind when the first one collides with the account's
 * UNIQUE (account_id, code) — retried up to 3 times, then the
 * error is thrown so the caller can report it instead of
 * pretending the reward exists.
 */
export async function createSalesPromoCode(
  db: SupabaseClient,
  input: Omit<SalesPromoCodeInput, 'discount_type' | 'is_active'> & {
    code: string;
  },
  regenerateCode: () => string
): Promise<{ id: string; code: string }> {
  let code = input.code;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { data, error } = await db
      .from('promo_codes')
      .insert({
        account_id: input.account_id,
        code,
        discount_type: 'percent',
        discount_value: input.discount_value,
        expires_at: input.expires_at,
        max_uses: input.max_uses,
        is_active: true,
      })
      .select('id')
      .single();
    if (!error && data) {
      return { id: (data as { id: string }).id, code };
    }
    lastError = error;
    if ((error as { code?: string } | null)?.code === '23505') {
      code = regenerateCode();
      continue;
    }
    break;
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('failed to create promo code');
}

/** True when a Supabase error means the table is missing. */
export function isMissingTable(error: unknown): boolean {
  return isMissingTableError(error);
}

/** Add whole days to a date (pure). */
export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

/**
 * Fill a translation template: `{name}` placeholders are replaced
 * from `values`. Unknown placeholders are left as-is so a missing
 * value is visible instead of silently vanishing.
 */
export function formatTemplate(
  template: string,
  values: Record<string, string | number>
): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in values ? String(values[key]) : match
  );
}
