/**
 * Profit report (Phase 6, feature 2).
 *
 * Revenue comes from orders (non-cancelled only — a cancelled
 * order brings in no money and incurs no cost). Costs are MANUAL
 * inputs: the admin enters a cost per order (Rs) for each service
 * in the UI. There is NO automatic cost source anywhere in this
 * codebase — no supplier API, no cost column on orders, nothing
 * to derive a cost from — so a service with no entered cost is
 * reported with `has_cost: false` and excluded from the cost and
 * profit totals rather than guessed at zero.
 *
 * Everything pure except `getProfitReport`, which fetches the two
 * inputs (orders + service_costs) and hands them to the pure
 * `computeProfitReport`.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { fetchAllPages } from '@/lib/supabase/paged-query';

export interface ProfitOrderRow {
  service_name: string;
  total_rs: number;
  status: string;
}

export interface ServiceCostRow {
  service_name: string;
  /** Manual cost per order, in Rs. */
  cost_rs: number;
}

export interface ServiceProfit {
  service_name: string;
  orders: number;
  revenue_rs: number;
  /** Manual per-order cost, null when no cost was entered. */
  cost_per_order_rs: number | null;
  total_cost_rs: number | null;
  /** Revenue minus cost, null when no cost was entered. */
  profit_rs: number | null;
  has_cost: boolean;
}

export interface ProfitReport {
  services: ServiceProfit[];
  totals: {
    orders: number;
    revenue_rs: number;
    /** Cost total over services WITH a cost only. */
    total_cost_rs: number;
    /** Profit total over services WITH a cost only. */
    profit_rs: number;
    /** Services that earned revenue but have no cost entered. */
    services_missing_cost: string[];
  };
}

/**
 * Pure: revenue per service from non-cancelled orders, minus the
 * manual per-order cost where one exists. Cancelled orders are
 * skipped entirely. Services that only ever appear on cancelled
 * orders do not appear in the report.
 */
export function computeProfitReport(
  orders: readonly ProfitOrderRow[],
  costs: readonly ServiceCostRow[]
): ProfitReport {
  const costByService = new Map<string, number>();
  for (const cost of costs) {
    if (typeof cost.cost_rs !== 'number' || !Number.isFinite(cost.cost_rs) || cost.cost_rs < 0) {
      continue;
    }
    costByService.set(cost.service_name, cost.cost_rs);
  }

  const byService = new Map<string, { orders: number; revenue_rs: number }>();
  for (const order of orders) {
    if (order.status === 'cancelled') continue;
    const total = Number(order.total_rs);
    if (!Number.isFinite(total)) continue;
    const entry = byService.get(order.service_name) ?? { orders: 0, revenue_rs: 0 };
    entry.orders += 1;
    entry.revenue_rs += total;
    byService.set(order.service_name, entry);
  }

  const services: ServiceProfit[] = [];
  let totalOrders = 0;
  let totalRevenue = 0;
  let totalCost = 0;
  let totalProfit = 0;
  const missingCost: string[] = [];

  for (const [serviceName, entry] of [...byService.entries()].sort((a, b) =>
    a[0].localeCompare(b[0])
  )) {
    const costPerOrder = costByService.get(serviceName);
    const hasCost = costPerOrder !== undefined;
    const serviceTotalCost = hasCost ? costPerOrder * entry.orders : null;
    const profit = hasCost && serviceTotalCost !== null
      ? entry.revenue_rs - serviceTotalCost
      : null;
    services.push({
      service_name: serviceName,
      orders: entry.orders,
      revenue_rs: entry.revenue_rs,
      cost_per_order_rs: hasCost ? costPerOrder : null,
      total_cost_rs: serviceTotalCost,
      profit_rs: profit,
      has_cost: hasCost,
    });
    totalOrders += entry.orders;
    totalRevenue += entry.revenue_rs;
    if (hasCost && serviceTotalCost !== null && profit !== null) {
      totalCost += serviceTotalCost;
      totalProfit += profit;
    } else {
      missingCost.push(serviceName);
    }
  }

  return {
    services,
    totals: {
      orders: totalOrders,
      revenue_rs: totalRevenue,
      total_cost_rs: totalCost,
      profit_rs: totalProfit,
      services_missing_cost: missingCost,
    },
  };
}

export interface ServiceCostInput {
  service_name: unknown;
  cost_rs: unknown;
}

export type ServiceCostValidation =
  | { ok: true; service_name: string; cost_rs: number }
  | { ok: false; error: string };

/** Validate a cost upsert body: non-empty service name, cost >= 0. */
export function validateServiceCost(input: ServiceCostInput): ServiceCostValidation {
  const serviceName =
    typeof input.service_name === 'string' ? input.service_name.trim() : '';
  if (!serviceName) return { ok: false, error: 'service_name is required' };
  const cost =
    typeof input.cost_rs === 'number'
      ? input.cost_rs
      : typeof input.cost_rs === 'string' && input.cost_rs.trim() !== ''
        ? Number(input.cost_rs)
        : NaN;
  if (!Number.isFinite(cost) || cost < 0) {
    return { ok: false, error: 'cost_rs must be a number >= 0' };
  }
  return { ok: true, service_name: serviceName, cost_rs: cost };
}

/** Profit report for an account: orders + manual costs, computed. */
export async function getProfitReport(
  supabase: SupabaseClient,
  accountId: string
): Promise<ProfitReport> {
  const orders = await fetchAllPages<ProfitOrderRow>((from, to) =>
    supabase
      .from('orders')
      .select('service_name, total_rs, status')
      .eq('account_id', accountId)
      .range(from, to)
  );
  const { data: costs, error } = await supabase
    .from('service_costs')
    .select('service_name, cost_rs')
    .eq('account_id', accountId);
  if (error) throw new Error(error.message);
  return computeProfitReport(orders, (costs ?? []) as ServiceCostRow[]);
}
