import { describe, it, expect } from 'vitest';

import { computeTvStats } from './tv-stats';

const DATE = { year: 2026, month: 12, day: 8 };
const WINDOW = '2026-12-07T19:00:00.000Z';

describe('computeTvStats', () => {
  it('counts non-cancelled orders today and sums stored totals', () => {
    const stats = computeTvStats({
      ordersToday: [
        { total_rs: 500, status: 'delivered' },
        { total_rs: 250, status: 'payment_done' },
        { total_rs: 999, status: 'cancelled' },
      ],
      openChats: 7,
      aiHandledToday: 12,
      date: DATE,
      windowStart: WINDOW,
    });
    expect(stats.orders_today).toBe(2);
    expect(stats.revenue_today_rs).toBe(750);
    expect(stats.open_chats).toBe(7);
    expect(stats.ai_handled_today).toBe(12);
    expect(stats.date).toEqual(DATE);
    expect(stats.windowStart).toBe(WINDOW);
  });

  it('returns zeros for an empty day', () => {
    const stats = computeTvStats({
      ordersToday: [],
      openChats: 0,
      aiHandledToday: 0,
      date: DATE,
      windowStart: WINDOW,
    });
    expect(stats.orders_today).toBe(0);
    expect(stats.revenue_today_rs).toBe(0);
    expect(stats.open_chats).toBe(0);
    expect(stats.ai_handled_today).toBe(0);
  });
});
