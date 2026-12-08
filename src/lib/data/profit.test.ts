import { describe, it, expect } from 'vitest';

import { computeProfitReport, validateServiceCost } from './profit';

const orders = [
  { service_name: 'TikTok 1000 Likes', total_rs: 150, status: 'delivered' },
  { service_name: 'TikTok 1000 Likes', total_rs: 150, status: 'payment_done' },
  { service_name: 'TikTok 1000 Likes', total_rs: 150, status: 'cancelled' },
  { service_name: 'Canva Pro (1 Month)', total_rs: 299, status: 'delivered' },
];

describe('computeProfitReport', () => {
  it('subtracts the manual cost per order from revenue', () => {
    const report = computeProfitReport(orders, [
      { service_name: 'TikTok 1000 Likes', cost_rs: 100 },
      { service_name: 'Canva Pro (1 Month)', cost_rs: 200 },
    ]);
    const likes = report.services.find(
      (s) => s.service_name === 'TikTok 1000 Likes'
    )!;
    expect(likes.orders).toBe(2);
    expect(likes.revenue_rs).toBe(300);
    expect(likes.total_cost_rs).toBe(200);
    expect(likes.profit_rs).toBe(100);
    expect(report.totals.revenue_rs).toBe(599);
    expect(report.totals.total_cost_rs).toBe(400);
    expect(report.totals.profit_rs).toBe(199);
    expect(report.totals.services_missing_cost).toEqual([]);
  });

  it('excludes cancelled orders from revenue and counts', () => {
    const report = computeProfitReport(orders, [
      { service_name: 'TikTok 1000 Likes', cost_rs: 100 },
    ]);
    expect(report.totals.orders).toBe(3);
    expect(report.totals.revenue_rs).toBe(599);
  });

  it('reports null profit for services with no cost entered', () => {
    const report = computeProfitReport(orders, [
      { service_name: 'TikTok 1000 Likes', cost_rs: 100 },
    ]);
    const canva = report.services.find(
      (s) => s.service_name === 'Canva Pro (1 Month)'
    )!;
    expect(canva.has_cost).toBe(false);
    expect(canva.cost_per_order_rs).toBe(null);
    expect(canva.profit_rs).toBe(null);
    expect(report.totals.services_missing_cost).toEqual([
      'Canva Pro (1 Month)',
    ]);
    // Totals only cover services with a cost.
    expect(report.totals.total_cost_rs).toBe(200);
    expect(report.totals.profit_rs).toBe(100);
  });

  it('returns empty services for no orders', () => {
    expect(computeProfitReport([], [])).toEqual({
      services: [],
      totals: {
        orders: 0,
        revenue_rs: 0,
        total_cost_rs: 0,
        profit_rs: 0,
        services_missing_cost: [],
      },
    });
  });

  it('ignores negative or non-finite costs', () => {
    const report = computeProfitReport(
      [{ service_name: 'X', total_rs: 100, status: 'delivered' }],
      [{ service_name: 'X', cost_rs: -5 }]
    );
    expect(report.services[0].has_cost).toBe(false);
  });
});

describe('validateServiceCost', () => {
  it('accepts a valid name and cost', () => {
    expect(
      validateServiceCost({ service_name: 'TikTok 1000 Likes', cost_rs: 100 })
    ).toEqual({ ok: true, service_name: 'TikTok 1000 Likes', cost_rs: 100 });
  });

  it('accepts a numeric string cost and zero', () => {
    expect(validateServiceCost({ service_name: 'X', cost_rs: '0' })).toEqual({
      ok: true,
      service_name: 'X',
      cost_rs: 0,
    });
  });

  it('rejects a missing name and a negative cost', () => {
    expect(validateServiceCost({ service_name: '  ', cost_rs: 1 })).toEqual({
      ok: false,
      error: 'service_name is required',
    });
    expect(validateServiceCost({ service_name: 'X', cost_rs: -1 })).toEqual({
      ok: false,
      error: 'cost_rs must be a number >= 0',
    });
    expect(validateServiceCost({ service_name: 'X', cost_rs: 'free' })).toEqual({
      ok: false,
      error: 'cost_rs must be a number >= 0',
    });
  });
});
