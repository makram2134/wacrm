/**
 * Broadcast segments — named customer segments for broadcasts.
 *
 * A segment is a list of rules (JSONB `rules` on `broadcast_segments`,
 * migration 076) combined with AND. An empty rules array means "all".
 *
 * Rule kinds:
 *   all             — every contact in the account
 *   service_buyers  — {service_name} bought the service (orders table,
 *                     service_name ILIKE match)
 *   inactive_days   — {days} no inbound message in that long
 *   tag             — {tag_id} contact has the tag (contact_tags)
 *   has_orders      — {min_orders} at least N orders placed
 *   no_orders       — never placed an order
 *
 * Inactivity is measured from `conversations.last_inbound_at`, which
 * migration 059's `track_conversation_message_times` trigger maintains
 * as the latest customer (`sender_type = 'customer'`) message per
 * conversation. A contact with no conversation at all — or a
 * conversation with no inbound message — has no inbound timestamp and
 * counts as inactive. If `last_inbound_at` is unavailable (column
 * missing on an old database), the resolver falls back to
 * `conversations.updated_at` as the activity proxy.
 *
 * Missing-table behaviour: the `orders` table lands with migration
 * 069, the segments table with 076. A missing `orders` table is not
 * an error — `service_buyers` / `has_orders` simply match nobody and
 * `no_orders` matches everybody (there are no orders to contradict
 * it). A missing `broadcast_segments` table is handled by the API
 * routes (empty list / 404), not here.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingTableError } from '@/lib/sales/db';
import { fetchAllPages } from '@/lib/supabase/paged-query';
import type { Contact } from '@/types';

export type SegmentRuleKind =
  | 'all'
  | 'service_buyers'
  | 'inactive_days'
  | 'tag'
  | 'has_orders'
  | 'no_orders';

export interface SegmentRuleBase {
  kind: SegmentRuleKind;
}

export type SegmentRule =
  | { kind: 'all' }
  | { kind: 'service_buyers'; service_name: string }
  | { kind: 'inactive_days'; days: number }
  | { kind: 'tag'; tag_id: string }
  | { kind: 'has_orders'; min_orders: number }
  | { kind: 'no_orders' };

export const SEGMENT_RULE_KINDS: readonly SegmentRuleKind[] = [
  'all',
  'service_buyers',
  'inactive_days',
  'tag',
  'has_orders',
  'no_orders',
] as const;

export type ValidateSegmentRulesResult =
  { ok: true; rules: SegmentRule[] } | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * Pure validation for a segment `rules` payload. Accepts unknown JSON
 * (what the API route parsed) and returns the typed rules or the list
 * of problems. Extra fields on a rule are ignored.
 */
export function validateSegmentRules(
  rules: unknown
): ValidateSegmentRulesResult {
  if (!Array.isArray(rules)) {
    return { ok: false, errors: ['rules must be an array'] };
  }

  const errors: string[] = [];
  const valid: SegmentRule[] = [];

  rules.forEach((raw, index) => {
    const at = `rules[${index}]`;
    if (!isRecord(raw)) {
      errors.push(`${at} must be an object`);
      return;
    }
    const kind = raw.kind;
    if (
      typeof kind !== 'string' ||
      !(SEGMENT_RULE_KINDS as readonly string[]).includes(kind)
    ) {
      errors.push(
        `${at}.kind must be one of: ${SEGMENT_RULE_KINDS.join(', ')} (got ${JSON.stringify(kind)})`
      );
      return;
    }

    switch (kind) {
      case 'all':
        valid.push({ kind: 'all' });
        break;
      case 'service_buyers': {
        const name =
          typeof raw.service_name === 'string' ? raw.service_name.trim() : '';
        if (!name) {
          errors.push(`${at}.service_name is required`);
        } else {
          valid.push({ kind: 'service_buyers', service_name: name });
        }
        break;
      }
      case 'inactive_days': {
        if (!isPositiveInt(raw.days)) {
          errors.push(`${at}.days must be a whole number greater than 0`);
        } else {
          valid.push({ kind: 'inactive_days', days: raw.days });
        }
        break;
      }
      case 'tag': {
        const tagId = typeof raw.tag_id === 'string' ? raw.tag_id.trim() : '';
        if (!tagId) {
          errors.push(`${at}.tag_id is required`);
        } else {
          valid.push({ kind: 'tag', tag_id: tagId });
        }
        break;
      }
      case 'has_orders': {
        if (!isPositiveInt(raw.min_orders)) {
          errors.push(`${at}.min_orders must be a whole number greater than 0`);
        } else {
          valid.push({ kind: 'has_orders', min_orders: raw.min_orders });
        }
        break;
      }
      case 'no_orders':
        valid.push({ kind: 'no_orders' });
        break;
    }
  });

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, rules: valid };
}

/** Escape LIKE wildcards so an ILIKE needle matches literally. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

type OrderRow = { contact_id: string; service_name: string };

async function fetchOrderContactIds(
  db: SupabaseClient,
  accountId: string,
  serviceName?: string
): Promise<Set<string>> {
  try {
    const rows = await fetchAllPages<OrderRow>((from, to) => {
      let query = db
        .from('orders')
        .select('contact_id, service_name')
        .eq('account_id', accountId);
      if (serviceName !== undefined) {
        query = query.ilike('service_name', `%${escapeLike(serviceName)}%`);
      }
      return query.order('id').range(from, to);
    });
    return new Set(rows.map((row) => row.contact_id));
  } catch (err) {
    // No orders table yet (pre-069): nobody bought anything.
    if (isMissingTableError(err)) return new Set();
    throw err;
  }
}

async function fetchOrderCounts(
  db: SupabaseClient,
  accountId: string
): Promise<Map<string, number>> {
  try {
    const rows = await fetchAllPages<OrderRow>((from, to) =>
      db
        .from('orders')
        .select('contact_id, service_name')
        .eq('account_id', accountId)
        .order('id')
        .range(from, to)
    );
    const counts = new Map<string, number>();
    for (const row of rows) {
      counts.set(row.contact_id, (counts.get(row.contact_id) ?? 0) + 1);
    }
    return counts;
  } catch (err) {
    if (isMissingTableError(err)) return new Map();
    throw err;
  }
}

async function fetchTaggedContactIds(
  db: SupabaseClient,
  tagId: string
): Promise<Set<string>> {
  const rows = await fetchAllPages<{ contact_id: string }>((from, to) =>
    db
      .from('contact_tags')
      .select('contact_id')
      .eq('tag_id', tagId)
      .order('id')
      .range(from, to)
  );
  return new Set(rows.map((row) => row.contact_id));
}

interface ConversationActivityRow {
  contact_id: string;
  last_inbound_at: string | null;
  updated_at: string | null;
}

/**
 * Latest inbound timestamp per contact, from
 * `conversations.last_inbound_at` (migration 059 trigger). Falls back
 * to `updated_at` when the column is missing. Contacts absent from the
 * map never had a conversation, so they have no inbound timestamp.
 */
async function fetchLastInboundByContact(
  db: SupabaseClient,
  accountId: string
): Promise<Map<string, number | null>> {
  const byContact = new Map<string, number | null>();
  const apply = (
    rows: ConversationActivityRow[],
    column: 'last_inbound_at' | 'updated_at'
  ) => {
    for (const row of rows) {
      const raw = row[column];
      const time = raw ? new Date(raw).getTime() : NaN;
      const value = Number.isFinite(time) ? time : null;
      const prev = byContact.get(row.contact_id);
      if (prev === undefined) {
        byContact.set(row.contact_id, value);
      } else if (value !== null && (prev === null || value > prev)) {
        byContact.set(row.contact_id, value);
      }
    }
  };

  try {
    const rows = await fetchAllPages<ConversationActivityRow>((from, to) =>
      db
        .from('conversations')
        .select('contact_id, last_inbound_at, updated_at')
        .eq('account_id', accountId)
        .order('id')
        .range(from, to)
    );
    apply(rows, 'last_inbound_at');
    return byContact;
  } catch (err) {
    // Column missing on an old database (pre-059): retry on updated_at
    // as the activity proxy instead of failing the whole segment.
    const message = err instanceof Error ? err.message : '';
    const isMissingColumn =
      (err as { code?: unknown }).code === '42703' ||
      message.includes('last_inbound_at');
    if (!isMissingColumn) throw err;
    const rows = await fetchAllPages<{
      contact_id: string;
      updated_at: string | null;
    }>((from, to) =>
      db
        .from('conversations')
        .select('contact_id, updated_at')
        .eq('account_id', accountId)
        .order('id')
        .range(from, to)
    );
    apply(
      rows.map((row) => ({
        contact_id: row.contact_id,
        last_inbound_at: null,
        updated_at: row.updated_at,
      })),
      'updated_at'
    );
    return byContact;
  }
}

/**
 * Resolve a segment's rules to the matching contacts (AND-combined).
 * Empty rules match every contact in the account. `now` is injectable
 * so `inactive_days` is testable without freezing the clock.
 */
export async function resolveSegmentContacts(
  db: SupabaseClient,
  accountId: string,
  rules: SegmentRule[],
  now: Date = new Date()
): Promise<Contact[]> {
  const contacts = await fetchAllPages<Contact>((from, to) =>
    db
      .from('contacts')
      .select('*')
      .eq('account_id', accountId)
      .order('id')
      .range(from, to)
  );

  if (!rules || rules.length === 0) return contacts;

  let matching = new Set(contacts.map((contact) => contact.id));

  for (const rule of rules) {
    if (matching.size === 0) break;
    switch (rule.kind) {
      case 'all':
        break;
      case 'service_buyers': {
        const buyers = await fetchOrderContactIds(
          db,
          accountId,
          rule.service_name
        );
        matching = new Set([...matching].filter((id) => buyers.has(id)));
        break;
      }
      case 'tag': {
        const tagged = await fetchTaggedContactIds(db, rule.tag_id);
        matching = new Set([...matching].filter((id) => tagged.has(id)));
        break;
      }
      case 'has_orders': {
        const counts = await fetchOrderCounts(db, accountId);
        matching = new Set(
          [...matching].filter((id) => (counts.get(id) ?? 0) >= rule.min_orders)
        );
        break;
      }
      case 'no_orders': {
        const buyers = await fetchOrderContactIds(db, accountId);
        matching = new Set([...matching].filter((id) => !buyers.has(id)));
        break;
      }
      case 'inactive_days': {
        const cutoff = now.getTime() - rule.days * 24 * 60 * 60 * 1000;
        const lastInbound = await fetchLastInboundByContact(db, accountId);
        matching = new Set(
          [...matching].filter((id) => {
            // No timestamp at all (never messaged inbound) counts as
            // inactive — there is no inbound message within the window.
            if (!lastInbound.has(id)) return true;
            const last = lastInbound.get(id) ?? null;
            return last === null || last < cutoff;
          })
        );
        break;
      }
    }
  }

  return contacts.filter((contact) => matching.has(contact.id));
}
