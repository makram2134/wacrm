/**
 * Shift handover (Phase 5, feature 4).
 *
 * End-of-shift note: the outgoing agent's open chats, pending
 * orders and a free-text note, passed to the next agent. The
 * handover is a record — it never reassigns chats or changes
 * orders; the incoming agent reads it on the Team hub and picks
 * the work up. The recipient acknowledges it in-app; an
 * unacknowledged handover stays visible as pending.
 *
 * Snapshots are explicit id lists supplied at creation (the
 * client prefills them from the inbox / orders list). When the
 * client omits them, the route auto-collects: the outgoing
 * agent's open chats and the account's pending orders. Ids are
 * verified server-side — a conversation id must belong to this
 * account, an order id must be a pending order in this account —
 * so a handover can never point at another account's work.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingTableError } from '@/lib/sales/db';
import { fetchAllPages } from '@/lib/supabase/paged-query';

export interface ShiftHandover {
  id: string;
  account_id: string;
  from_user_id: string;
  /** Null = open handover, for whoever picks up the next shift. */
  to_user_id: string | null;
  open_conversation_ids: string[];
  pending_order_ids: string[];
  note: string;
  created_at: string;
  acknowledged_at: string | null;
  acknowledged_by: string | null;
}

export interface NewHandoverInput {
  /** Null = open handover for the next shift, whoever that is. */
  to_user_id?: string | null;
  open_conversation_ids?: string[];
  pending_order_ids?: string[];
  note?: string;
}

export type ValidateHandoverInputResult =
  | { ok: true; handover: NewHandoverInput }
  | { ok: false; errors: string[] };

export const MAX_HANDOVER_NOTE_LENGTH = 2000;
export const MAX_HANDOVER_CONVERSATIONS = 50;
export const MAX_HANDOVER_ORDERS = 50;
/** Order statuses that still need someone's attention. */
export const PENDING_ORDER_STATUSES = ['order_placed', 'payment_done'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanIdList(
  value: unknown,
  field: string,
  max: number,
  errors: string[]
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    errors.push(`${field} must be an array`);
    return [];
  }
  const ids = value.filter(
    (id): id is string => typeof id === 'string' && id.trim() !== ''
  );
  if (ids.length !== value.length) {
    errors.push(`${field} must contain only ids`);
  }
  if (ids.length > max) {
    errors.push(`${field} must contain at most ${max} ids`);
  }
  return [...new Set(ids)];
}

/**
 * Pure validation for a handover payload. A handover with no open
 * chats, no pending orders and no note says nothing — at least one
 * of the three must be present.
 */
export function validateHandoverInput(
  body: unknown
): ValidateHandoverInputResult {
  if (!isRecord(body)) {
    return { ok: false, errors: ['handover must be a JSON object'] };
  }

  const errors: string[] = [];

  const toUserId =
    body.to_user_id === undefined || body.to_user_id === null
      ? null
      : typeof body.to_user_id === 'string' && body.to_user_id.trim() !== ''
        ? body.to_user_id.trim()
        : null;
  if (
    body.to_user_id !== undefined &&
    body.to_user_id !== null &&
    typeof body.to_user_id !== 'string'
  ) {
    errors.push('to_user_id must be a user id or null');
  }

  const openConversationIds = cleanIdList(
    body.open_conversation_ids,
    'open_conversation_ids',
    MAX_HANDOVER_CONVERSATIONS,
    errors
  );
  const pendingOrderIds = cleanIdList(
    body.pending_order_ids,
    'pending_order_ids',
    MAX_HANDOVER_ORDERS,
    errors
  );

  const note =
    typeof body.note === 'string' ? body.note.trim() : '';
  if (note.length > MAX_HANDOVER_NOTE_LENGTH) {
    errors.push(`note must be at most ${MAX_HANDOVER_NOTE_LENGTH} characters`);
  }

  if (
    openConversationIds.length === 0 &&
    pendingOrderIds.length === 0 &&
    note === ''
  ) {
    errors.push(
      'handover needs at least one open chat, pending order or note'
    );
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    handover: {
      to_user_id: toUserId,
      open_conversation_ids: openConversationIds,
      pending_order_ids: pendingOrderIds,
      note,
    },
  };
}

/**
 * The outgoing agent's open chats: assigned to them, status open
 * or pending. Returned newest-activity first.
 */
export async function collectOpenChats(
  db: SupabaseClient,
  accountId: string,
  agentUserId: string
): Promise<string[]> {
  const { data, error } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .eq('assigned_agent_id', agentUserId)
    .in('status', ['open', 'pending'])
    .order('updated_at', { ascending: false })
    .limit(MAX_HANDOVER_CONVERSATIONS);
  if (error) throw error;
  return ((data ?? []) as { id: string }[]).map((row) => row.id);
}

/**
 * The account's pending orders (placed or paid, not yet delivered
 * or cancelled), newest first. Account-wide on purpose: the next
 * shift inherits the queue, not just one agent's slice.
 */
export async function collectPendingOrders(
  db: SupabaseClient,
  accountId: string
): Promise<string[]> {
  const { data, error } = await db
    .from('orders')
    .select('id')
    .eq('account_id', accountId)
    .in('status', [...PENDING_ORDER_STATUSES])
    .order('created_at', { ascending: false })
    .limit(MAX_HANDOVER_ORDERS);
  if (error) throw error;
  return ((data ?? []) as { id: string }[]).map((row) => row.id);
}

/**
 * Verify snapshot ids belong to this account before they are
 * stored: every conversation id must be a conversation in this
 * account, every order id a pending order in this account. Returns
 * the ids that failed the check (empty = all good).
 */
export async function findInvalidHandoverIds(
  db: SupabaseClient,
  accountId: string,
  conversationIds: string[],
  orderIds: string[]
): Promise<{ conversations: string[]; orders: string[] }> {
  const invalid: { conversations: string[]; orders: string[] } = {
    conversations: [],
    orders: [],
  };
  if (conversationIds.length > 0) {
    const { data, error } = await db
      .from('conversations')
      .select('id')
      .eq('account_id', accountId)
      .in('id', conversationIds);
    if (error) throw error;
    const found = new Set(((data ?? []) as { id: string }[]).map((r) => r.id));
    invalid.conversations = conversationIds.filter((id) => !found.has(id));
  }
  if (orderIds.length > 0) {
    const { data, error } = await db
      .from('orders')
      .select('id')
      .eq('account_id', accountId)
      .in('id', orderIds)
      .in('status', [...PENDING_ORDER_STATUSES]);
    if (error) throw error;
    const found = new Set(((data ?? []) as { id: string }[]).map((r) => r.id));
    invalid.orders = orderIds.filter((id) => !found.has(id));
  }
  return invalid;
}

const HANDOVER_SELECT =
  'id, account_id, from_user_id, to_user_id, open_conversation_ids, pending_order_ids, note, created_at, acknowledged_at, acknowledged_by';

/** Create a handover record. Never reassigns or mutates chats/orders. */
export async function createHandover(
  db: SupabaseClient,
  accountId: string,
  fromUserId: string,
  input: NewHandoverInput
): Promise<ShiftHandover> {
  const { data, error } = await db
    .from('shift_handovers')
    .insert({
      account_id: accountId,
      from_user_id: fromUserId,
      to_user_id: input.to_user_id ?? null,
      open_conversation_ids: input.open_conversation_ids ?? [],
      pending_order_ids: input.pending_order_ids ?? [],
      note: input.note ?? '',
    })
    .select(HANDOVER_SELECT)
    .single();
  if (error) throw error;
  return data as ShiftHandover;
}

/**
 * List the account's handovers, newest first. `toUserId` narrows
 * to handovers addressed to one agent; `onlyUnacknowledged`
 * narrows to the pending queue for the Team hub. A missing table
 * reads as an empty list.
 */
export async function listHandovers(
  db: SupabaseClient,
  accountId: string,
  filters?: { toUserId?: string; onlyUnacknowledged?: boolean }
): Promise<ShiftHandover[]> {
  try {
    const rows = await fetchAllPages<ShiftHandover>((from, to) => {
      let query = db
        .from('shift_handovers')
        .select(HANDOVER_SELECT)
        .eq('account_id', accountId);
      if (filters?.toUserId !== undefined) {
        query = query.eq('to_user_id', filters.toUserId);
      }
      if (filters?.onlyUnacknowledged) {
        query = query.is('acknowledged_at', null);
      }
      return query.order('created_at', { ascending: false }).range(from, to);
    });
    return rows;
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

/**
 * Acknowledge a handover. Only the named recipient may do it — or
 * any agent when the handover is open (to_user_id null). Returns
 * the updated row, or null when the handover is not in this
 * account / already acknowledged / not the caller's to acknowledge.
 */
export async function acknowledgeHandover(
  db: SupabaseClient,
  accountId: string,
  handoverId: string,
  userId: string
): Promise<ShiftHandover | null> {
  const { data: existing, error: loadError } = await db
    .from('shift_handovers')
    .select(HANDOVER_SELECT)
    .eq('id', handoverId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (loadError) throw loadError;
  const row = existing as ShiftHandover | null;
  if (!row || row.acknowledged_at !== null) return null;
  if (row.to_user_id !== null && row.to_user_id !== userId) return null;

  const { data, error } = await db
    .from('shift_handovers')
    .update({
      acknowledged_at: new Date().toISOString(),
      acknowledged_by: userId,
    })
    .eq('id', handoverId)
    .eq('account_id', accountId)
    .select(HANDOVER_SELECT)
    .single();
  if (error) throw error;
  return data as ShiftHandover;
}
