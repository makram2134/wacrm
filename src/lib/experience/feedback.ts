/**
 * Order feedback ratings (Phase 4, feature 4).
 *
 * After an order is delivered, the agent records a 1–5 star
 * rating (+ optional comment) for that order. One rating per
 * order — saving again updates the existing row.
 *
 * HONEST SCOPE: this is record + API + UI only. The rating
 * request itself is sent by the agent through the existing
 * template/broadcast flow; nothing here auto-sends anything.
 * A rating for a not-yet-delivered order is rejected — feedback
 * is a post-delivery record.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingTableError } from '@/lib/sales/db';
import { fetchAllPages } from '@/lib/supabase/paged-query';
import type { Order } from '@/lib/orders/types';

export const MIN_RATING = 1;
export const MAX_RATING = 5;
export const MAX_COMMENT_LENGTH = 1000;

export function isValidRating(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_RATING &&
    value <= MAX_RATING
  );
}

export interface OrderFeedback {
  id: string;
  account_id: string;
  order_id: string;
  rating: number;
  comment: string | null;
  created_at: string;
}

export interface NewFeedbackInput {
  order_id: string;
  rating: number;
  comment?: string | null;
}

export type ValidateFeedbackInputResult =
  { ok: true; feedback: NewFeedbackInput } | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Pure validation for a feedback payload. Accepts unknown JSON
 * (what the API route parsed) and returns the typed input or the
 * list of problems.
 */
export function validateFeedbackInput(
  body: unknown
): ValidateFeedbackInputResult {
  if (!isRecord(body)) {
    return { ok: false, errors: ['feedback must be a JSON object'] };
  }

  const errors: string[] = [];

  const orderId = typeof body.order_id === 'string' ? body.order_id.trim() : '';
  if (!orderId) errors.push('order_id is required');

  if (!isValidRating(body.rating)) {
    errors.push('rating must be a whole number from 1 to 5');
  }

  let comment: string | null = null;
  if (body.comment !== undefined && body.comment !== null) {
    if (typeof body.comment !== 'string') {
      errors.push('comment must be a string');
    } else if (body.comment.length > MAX_COMMENT_LENGTH) {
      errors.push(`comment must be at most ${MAX_COMMENT_LENGTH} characters`);
    } else {
      comment = body.comment.trim() === '' ? null : body.comment.trim();
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    feedback: {
      order_id: orderId,
      rating: body.rating as number,
      comment,
    },
  };
}

/**
 * List the account's feedback rows, newest first. An optional
 * order_id narrows to one order. A missing table reads as an
 * empty list, never a throw.
 */
export async function listFeedback(
  db: SupabaseClient,
  accountId: string,
  orderId?: string
): Promise<OrderFeedback[]> {
  try {
    const rows = await fetchAllPages<OrderFeedback>((from, to) => {
      let query = db
        .from('order_feedback')
        .select('*')
        .eq('account_id', accountId);
      if (orderId !== undefined) query = query.eq('order_id', orderId);
      return query.order('created_at', { ascending: false }).range(from, to);
    });
    return rows;
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

/** The feedback row for one order, or null when none was recorded. */
export async function getFeedbackForOrder(
  db: SupabaseClient,
  accountId: string,
  orderId: string
): Promise<OrderFeedback | null> {
  try {
    const { data, error } = await db
      .from('order_feedback')
      .select('*')
      .eq('account_id', accountId)
      .eq('order_id', orderId)
      .maybeSingle();

    if (error) throw new Error(error.message);
    return (data as OrderFeedback | null) ?? null;
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
}

/**
 * Delivered orders in the account that have no feedback row yet —
 * the pending-feedback list. A missing orders or feedback table
 * reads as an empty list, never a throw.
 */
export async function listPendingFeedbackOrders(
  db: SupabaseClient,
  accountId: string
): Promise<Order[]> {
  let orders: Order[];
  try {
    orders = await fetchAllPages<Order>((from, to) =>
      db
        .from('orders')
        .select('*')
        .eq('account_id', accountId)
        .eq('status', 'delivered')
        .order('created_at', { ascending: false })
        .range(from, to)
    );
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }

  const rated = await listFeedback(db, accountId);
  const ratedOrderIds = new Set(rated.map((row) => row.order_id));
  return orders.filter((order) => !ratedOrderIds.has(order.id));
}

/**
 * Record (or update) the rating for an order. The order must
 * exist in the account and be `delivered`; anything else throws
 * an Error whose message the route maps to 404 / 400.
 */
export async function saveFeedback(
  db: SupabaseClient,
  accountId: string,
  input: NewFeedbackInput
): Promise<OrderFeedback> {
  let order: { status?: string } | null;
  try {
    const { data, error } = await db
      .from('orders')
      .select('status')
      .eq('id', input.order_id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    order = data as { status?: string } | null;
  } catch (err) {
    if (isMissingTableError(err)) {
      throw new Error('orders are not available yet');
    }
    throw err;
  }

  if (!order) throw new Error('order not found');
  if (order.status !== 'delivered') {
    throw new Error('feedback can only be recorded for delivered orders');
  }

  const existing = await getFeedbackForOrder(db, accountId, input.order_id);
  if (existing) {
    const { data, error } = await db
      .from('order_feedback')
      .update({ rating: input.rating, comment: input.comment ?? null })
      .eq('id', existing.id)
      .eq('account_id', accountId)
      .select('*')
      .single();
    if (error) throw new Error(error.message);
    return data as OrderFeedback;
  }

  const { data, error } = await db
    .from('order_feedback')
    .insert({
      account_id: accountId,
      order_id: input.order_id,
      rating: input.rating,
      comment: input.comment ?? null,
    })
    .select('*')
    .single();
  if (error) throw new Error(error.message);
  return data as OrderFeedback;
}
