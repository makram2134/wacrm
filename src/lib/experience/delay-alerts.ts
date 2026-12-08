/**
 * Order delay alerts (Phase 4, feature 7).
 *
 * An order is overdue when it is still open (order_placed or
 * payment_done) past its expected delivery time: created_at +
 * the account's `order_delay_hours` threshold (default 48h,
 * from `experience_settings`). The dashboard card lists the
 * overdue orders so the agent sees them in-app — no WhatsApp
 * message is sent by this feature.
 *
 * Missing-table behaviour: a missing `orders` or
 * `experience_settings` table reads as "no overdue orders",
 * never a 500.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingTableError } from '@/lib/sales/db';
import { fetchAllPages } from '@/lib/supabase/paged-query';
import { isOpenOrderStatus, type Order } from '@/lib/orders/types';

export const DEFAULT_ORDER_DELAY_HOURS = 48;

export interface OverdueOrder {
  order: Order;
  /** created_at + threshold, ISO string. */
  expected_delivery_at: string;
  /** Whole hours past the expected delivery time. */
  overdue_hours: number;
}

export interface DelayAlertSummary {
  threshold_hours: number;
  overdue: OverdueOrder[];
}

/** Pure: expected delivery time for an order created at `createdAt`. Null when the timestamp is unusable. */
export function computeExpectedDeliveryAt(
  createdAt: string,
  delayHours: number
): string | null {
  const created = new Date(createdAt).getTime();
  if (!Number.isFinite(created)) return null;
  return new Date(created + delayHours * 60 * 60 * 1000).toISOString();
}

/** Pure: is this order overdue at `now` under the threshold? */
export function isOrderOverdue(
  order: Pick<Order, 'status' | 'created_at'>,
  delayHours: number,
  now: Date = new Date()
): boolean {
  if (!isOpenOrderStatus(order.status)) return false;
  const expected = computeExpectedDeliveryAt(order.created_at, delayHours);
  if (expected === null) return false;
  return now.getTime() > new Date(expected).getTime();
}

/**
 * The account's delay threshold in hours. Falls back to the
 * default when the settings table is missing, the row is absent,
 * or the stored value is not a positive number.
 */
export async function getOrderDelayHours(
  db: SupabaseClient,
  accountId: string
): Promise<number> {
  try {
    const { data, error } = await db
      .from('experience_settings')
      .select('order_delay_hours')
      .eq('account_id', accountId)
      .maybeSingle();

    if (error) throw new Error(error.message);
    const hours = (data as { order_delay_hours?: unknown } | null)
      ?.order_delay_hours;
    if (typeof hours === 'number' && Number.isFinite(hours) && hours > 0) {
      return hours;
    }
    return DEFAULT_ORDER_DELAY_HOURS;
  } catch (err) {
    if (isMissingTableError(err)) return DEFAULT_ORDER_DELAY_HOURS;
    throw err;
  }
}

/**
 * Overdue orders for the account, oldest first. A missing
 * `orders` table reads as an empty list, never a throw.
 */
export async function listOverdueOrders(
  db: SupabaseClient,
  accountId: string,
  now: Date = new Date()
): Promise<DelayAlertSummary> {
  const thresholdHours = await getOrderDelayHours(db, accountId);

  let orders: Order[];
  try {
    orders = await fetchAllPages<Order>((from, to) =>
      db
        .from('orders')
        .select('*')
        .eq('account_id', accountId)
        .order('created_at', { ascending: true })
        .range(from, to)
    );
  } catch (err) {
    if (isMissingTableError(err)) {
      return { threshold_hours: thresholdHours, overdue: [] };
    }
    throw err;
  }

  const overdue: OverdueOrder[] = [];
  for (const order of orders) {
    if (!isOrderOverdue(order, thresholdHours, now)) continue;
    const expected = computeExpectedDeliveryAt(
      order.created_at,
      thresholdHours
    );
    if (expected === null) continue;
    overdue.push({
      order,
      expected_delivery_at: expected,
      overdue_hours: Math.floor(
        (now.getTime() - new Date(expected).getTime()) / (60 * 60 * 1000)
      ),
    });
  }
  return { threshold_hours: thresholdHours, overdue };
}
