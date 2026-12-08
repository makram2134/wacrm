/**
 * Customer history — pure aggregation for the contact-sidebar History
 * section (feature #10).
 *
 * Takes deal rows (with resolved pipeline-stage names) + order rows
 * and returns the totals the sidebar shows. All money is in Rs and
 * comes only from real DB values — nothing here invents a price.
 *
 * Definitions (per spec):
 * - totalOrders = deals in stages (Order Placed, Payment Done,
 *   Completed, Won) + orders in any non-cancelled status.
 * - totalSpentRs = deal values in stages (Payment Done, Completed,
 *   Won) + order totals with status (payment_done, delivered).
 * - lastOrderDate = max created_at across the counted entries.
 * - recent = up to 5 most recent counted entries.
 *
 * The orders table (migration 069) may not exist yet when this runs,
 * so callers pass `orders = []` when the orders query fails — the
 * aggregation itself is deals-only safe. `orders` is optional for
 * exactly that reason.
 */

/** A deal row as returned by the history API route (stage name resolved). */
export interface DealHistoryRow {
  title: string;
  /** NUMERIC value from the deals table; treated as Rs. */
  value: number | string | null;
  /** Resolved pipeline_stages.name, e.g. "Payment Done". */
  stageName: string | null;
  created_at: string;
}

/** An order row as returned by the history API route. */
export interface OrderHistoryRow {
  service_name: string;
  /** Total in Rs from the orders table. */
  total_rs: number | string | null;
  status: string;
  created_at: string;
}

export interface HistoryEntry {
  kind: "deal" | "order";
  /** Deal title or order service name. */
  title: string;
  /** Amount in Rs. */
  amountRs: number;
  /** ISO created_at of the entry. */
  date: string;
  /** Stage name (deals) or status (orders), shown as-is. */
  status: string;
}

export interface CustomerHistory {
  totalOrders: number;
  totalSpentRs: number;
  /** ISO date of the most recent counted entry, or null when none. */
  lastOrderDate: string | null;
  /** Up to 5 most recent counted entries, newest first. */
  recent: HistoryEntry[];
}

/** Deal stages that count as an order. */
export const ORDER_COUNT_STAGES = [
  "Order Placed",
  "Payment Done",
  "Completed",
  "Won",
] as const;

/** Deal stages whose value counts towards money spent. */
export const SPENT_STAGES = ["Payment Done", "Completed", "Won"] as const;

/** Order statuses that count towards money spent. */
export const SPENT_ORDER_STATUSES = ["payment_done", "delivered"] as const;

/** Order status that never counts (not an order at all). */
export const CANCELLED_ORDER_STATUS = "cancelled";

function toNumber(value: number | string | null | undefined): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function toTime(iso: string): number | null {
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : null;
}

/**
 * Format an Rs amount for display. The repo currency helper
 * (`src/lib/currency.ts`) has no PKR entry and `Intl` renders PKR as
 * "PKR 1,234", not "Rs" — so history amounts use plain "Rs X" with
 * grouped digits, as the spec allows.
 */
export function formatRs(amount: number | string | null | undefined): string {
  return `Rs ${toNumber(amount).toLocaleString(undefined, {
    maximumFractionDigits: 0,
  })}`;
}

export function aggregateCustomerHistory(
  deals: DealHistoryRow[],
  orders: OrderHistoryRow[] = [],
): CustomerHistory {
  const counted: HistoryEntry[] = [];
  let totalSpentRs = 0;

  for (const deal of deals ?? []) {
    const stageName = deal.stageName ?? "";
    if (!ORDER_COUNT_STAGES.includes(stageName as (typeof ORDER_COUNT_STAGES)[number])) {
      continue;
    }
    const amountRs = toNumber(deal.value);
    if (SPENT_STAGES.includes(stageName as (typeof SPENT_STAGES)[number])) {
      totalSpentRs += amountRs;
    }
    counted.push({
      kind: "deal",
      title: deal.title,
      amountRs,
      date: deal.created_at,
      status: stageName,
    });
  }

  for (const order of orders ?? []) {
    if (order.status === CANCELLED_ORDER_STATUS) continue;
    const amountRs = toNumber(order.total_rs);
    if (
      SPENT_ORDER_STATUSES.includes(
        order.status as (typeof SPENT_ORDER_STATUSES)[number],
      )
    ) {
      totalSpentRs += amountRs;
    }
    counted.push({
      kind: "order",
      title: order.service_name,
      amountRs,
      date: order.created_at,
      status: order.status,
    });
  }

  // Newest first; entries with an unparseable date sort last.
  counted.sort((a, b) => (toTime(b.date) ?? -1) - (toTime(a.date) ?? -1));

  const lastOrderDate = counted.length > 0 ? counted[0].date : null;

  return {
    totalOrders: counted.length,
    totalSpentRs,
    lastOrderDate,
    recent: counted.slice(0, 5),
  };
}
