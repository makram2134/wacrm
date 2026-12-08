import { describe, expect, it } from "vitest";
import {
  aggregateCustomerHistory,
  formatRs,
  type DealHistoryRow,
  type OrderHistoryRow,
} from "./customer-history";

const deal = (
  overrides: Partial<DealHistoryRow> = {},
): DealHistoryRow => ({
  title: "TikTok Likes 1K",
  value: 150,
  stageName: "Payment Done",
  created_at: "2026-12-01T10:00:00.000Z",
  ...overrides,
});

const order = (
  overrides: Partial<OrderHistoryRow> = {},
): OrderHistoryRow => ({
  service_name: "Instagram Followers 1K",
  total_rs: 500,
  status: "payment_done",
  created_at: "2026-12-02T10:00:00.000Z",
  ...overrides,
});

describe("aggregateCustomerHistory", () => {
  it("returns zeros and an empty list when there is no history", () => {
    expect(aggregateCustomerHistory([], [])).toEqual({
      totalOrders: 0,
      totalSpentRs: 0,
      lastOrderDate: null,
      recent: [],
    });
  });

  it("counts deals only in Order Placed / Payment Done / Completed / Won", () => {
    const result = aggregateCustomerHistory([
      deal({ stageName: "Order Placed", value: 100 }),
      deal({ stageName: "Payment Done", value: 200 }),
      deal({ stageName: "Completed", value: 300 }),
      deal({ stageName: "Won", value: 400 }),
      deal({ stageName: "New Lead", value: 999 }),
      deal({ stageName: "Qualified", value: 999 }),
      deal({ stageName: "Proposal Sent", value: 999 }),
      deal({ stageName: "Negotiation", value: 999 }),
      deal({ stageName: "In Progress", value: 999 }),
      deal({ stageName: null, value: 999 }),
    ]);
    // Only the first four count; the rest are pipeline, not orders.
    expect(result.totalOrders).toBe(4);
    // Spent excludes "Order Placed" (not paid yet).
    expect(result.totalSpentRs).toBe(200 + 300 + 400);
  });

  it("counts non-cancelled orders and spends only payment_done / delivered", () => {
    const result = aggregateCustomerHistory([], [
      order({ status: "order_placed", total_rs: 100 }),
      order({ status: "payment_done", total_rs: 200 }),
      order({ status: "delivered", total_rs: 300 }),
      order({ status: "cancelled", total_rs: 9999 }),
    ]);
    expect(result.totalOrders).toBe(3);
    expect(result.totalSpentRs).toBe(200 + 300);
  });

  it("combines deals and orders for totals", () => {
    const result = aggregateCustomerHistory(
      [deal({ value: 150, stageName: "Completed" })],
      [order({ total_rs: 500, status: "delivered" })],
    );
    expect(result.totalOrders).toBe(2);
    expect(result.totalSpentRs).toBe(650);
  });

  it("lastOrderDate is the max created_at across deals and orders", () => {
    const result = aggregateCustomerHistory(
      [deal({ created_at: "2026-12-01T10:00:00.000Z" })],
      [order({ created_at: "2026-12-05T10:00:00.000Z" })],
    );
    expect(result.lastOrderDate).toBe("2026-12-05T10:00:00.000Z");
  });

  it("lastOrderDate is null when nothing counts as an order", () => {
    const result = aggregateCustomerHistory([
      deal({ stageName: "New Lead" }),
    ]);
    expect(result.lastOrderDate).toBeNull();
  });

  it("recent holds at most 5 entries, newest first, counted entries only", () => {
    const deals = Array.from({ length: 4 }, (_, i) =>
      deal({
        title: `Deal ${i}`,
        created_at: `2026-12-0${i + 1}T10:00:00.000Z`,
      }),
    );
    const orders = [
      order({
        service_name: "Newest order",
        created_at: "2026-12-09T10:00:00.000Z",
      }),
      order({
        service_name: "Oldest order",
        created_at: "2026-11-01T10:00:00.000Z",
      }),
      // Cancelled: never appears in recent.
      order({
        service_name: "Cancelled order",
        status: "cancelled",
        created_at: "2026-12-10T10:00:00.000Z",
      }),
    ];
    const result = aggregateCustomerHistory(deals, orders);
    expect(result.totalOrders).toBe(6);
    expect(result.recent).toHaveLength(5);
    expect(result.recent[0].title).toBe("Newest order");
    expect(result.recent[0].kind).toBe("order");
    expect(result.recent[0].amountRs).toBe(500);
    expect(result.recent[0].status).toBe("payment_done");
    // The oldest entry is the one dropped from the top 5.
    expect(result.recent.map((e) => e.title)).not.toContain("Oldest order");
    expect(result.recent.map((e) => e.title)).not.toContain("Cancelled order");
  });

  it("recent carries the deal stage name as its status", () => {
    const result = aggregateCustomerHistory([
      deal({ title: "Won deal", stageName: "Won", value: 700 }),
    ]);
    expect(result.recent[0]).toEqual({
      kind: "deal",
      title: "Won deal",
      amountRs: 700,
      date: "2026-12-01T10:00:00.000Z",
      status: "Won",
    });
  });

  it("deals-only fallback: works when the orders table is absent", () => {
    // The route passes [] when the orders query errors (table missing);
    // the aggregate must still be correct — and the parameter is
    // optional so a caller can omit orders entirely.
    const withEmpty = aggregateCustomerHistory([
      deal({ value: 150, stageName: "Payment Done" }),
    ], []);
    const omitted = aggregateCustomerHistory([
      deal({ value: 150, stageName: "Payment Done" }),
    ]);
    for (const result of [withEmpty, omitted]) {
      expect(result.totalOrders).toBe(1);
      expect(result.totalSpentRs).toBe(150);
      expect(result.lastOrderDate).toBe("2026-12-01T10:00:00.000Z");
      expect(result.recent).toHaveLength(1);
    }
  });

  it("coerces null / non-numeric values to 0 instead of NaN", () => {
    const result = aggregateCustomerHistory(
      [deal({ value: null }), deal({ value: "abc" as unknown as number })],
      [order({ total_rs: null })],
    );
    expect(result.totalOrders).toBe(3);
    expect(result.totalSpentRs).toBe(0);
    expect(result.recent.every((e) => e.amountRs === 0)).toBe(true);
  });

  it("accepts numeric strings from NUMERIC columns", () => {
    const result = aggregateCustomerHistory(
      [deal({ value: "250" })],
      [order({ total_rs: "750" })],
    );
    expect(result.totalSpentRs).toBe(1000);
  });
});

describe("formatRs", () => {
  it("formats with the Rs prefix and grouped digits", () => {
    expect(formatRs(1234)).toBe("Rs 1,234");
    expect(formatRs(0)).toBe("Rs 0");
  });

  it("coerces null to Rs 0", () => {
    expect(formatRs(null)).toBe("Rs 0");
  });
});
