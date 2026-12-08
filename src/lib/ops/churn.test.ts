import { describe, it, expect } from 'vitest';

import {
  applyAiChurnScoring,
  computeChurnFeatures,
  scoreChurnRisk,
  type AtRiskCustomer,
  type ChurnFeatures,
} from './churn';

const NOW = new Date('2026-12-08T12:00:00.000Z');
const daysAgo = (n: number) =>
  new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000).toISOString();

function features(over: Partial<ChurnFeatures>): ChurnFeatures {
  return {
    contact_id: 'c1',
    order_count: 3,
    total_spent_rs: 1500,
    last_order_at: daysAgo(10),
    days_since_last_order: 10,
    orders_last_30d: 1,
    orders_prior_30d: 1,
    trend: 'flat',
    ...over,
  };
}

describe('computeChurnFeatures', () => {
  it('computes recency, frequency and trend per contact', () => {
    const out = computeChurnFeatures(
      [
        { contact_id: 'c1', total_rs: 500, status: 'delivered', created_at: daysAgo(5) },
        { contact_id: 'c1', total_rs: 1000, status: 'payment_done', created_at: daysAgo(40) },
        { contact_id: 'c1', total_rs: 999, status: 'cancelled', created_at: daysAgo(2) },
        { contact_id: 'c2', total_rs: 250, status: 'delivered', created_at: daysAgo(100) },
      ],
      NOW
    );

    expect(out).toHaveLength(2);
    const c1 = out.find((f) => f.contact_id === 'c1')!;
    // Cancelled order ignored.
    expect(c1.order_count).toBe(2);
    expect(c1.total_spent_rs).toBe(1500);
    expect(c1.days_since_last_order).toBe(5);
    expect(c1.orders_last_30d).toBe(1);
    expect(c1.orders_prior_30d).toBe(1);
    expect(c1.trend).toBe('flat');

    const c2 = out.find((f) => f.contact_id === 'c2')!;
    expect(c2.days_since_last_order).toBe(100);
    // No orders in either 30-day window, so the trend is flat —
    // the recency score still flags it.
    expect(c2.trend).toBe('flat');
    expect(c2.orders_last_30d).toBe(0);
    expect(c2.orders_prior_30d).toBe(0);
  });

  it('omits contacts with no non-cancelled orders', () => {
    const out = computeChurnFeatures(
      [{ contact_id: 'c1', total_rs: 100, status: 'cancelled', created_at: daysAgo(3) }],
      NOW
    );
    expect(out).toEqual([]);
  });
});

describe('scoreChurnRisk', () => {
  it('scores a recent repeat buyer low', () => {
    const s = scoreChurnRisk(features({}));
    expect(s.risk).toBe('low');
    expect(s.score).toBeLessThan(40);
  });

  it('scores a 100-day gap with a falling trend high', () => {
    const s = scoreChurnRisk(
      features({
        days_since_last_order: 100,
        last_order_at: daysAgo(100),
        orders_last_30d: 0,
        orders_prior_30d: 2,
        trend: 'down',
      })
    );
    expect(s.risk).toBe('high');
    expect(s.score).toBeGreaterThanOrEqual(70);
    expect(s.reasons.length).toBeGreaterThan(0);
  });

  it('scores a 45-day gap medium', () => {
    const s = scoreChurnRisk(
      features({
        days_since_last_order: 45,
        last_order_at: daysAgo(45),
        orders_last_30d: 0,
        orders_prior_30d: 1,
        trend: 'down',
      })
    );
    expect(s.risk).toBe('medium');
  });

  it('adds points for a single lifetime order', () => {
    const once = scoreChurnRisk(
      features({ order_count: 1, days_since_last_order: 35, last_order_at: daysAgo(35) })
    );
    const repeat = scoreChurnRisk(
      features({ order_count: 5, days_since_last_order: 35, last_order_at: daysAgo(35) })
    );
    expect(once.score).toBeGreaterThan(repeat.score);
  });
});

function candidate(over: Partial<AtRiskCustomer> = {}): AtRiskCustomer {
  const f = features({});
  const heuristic = scoreChurnRisk(f);
  return {
    contact_id: 'c1',
    name: 'Ayesha',
    phone: '923001111111',
    features: f,
    heuristic,
    risk: heuristic.risk,
    score: heuristic.score,
    reasons: heuristic.reasons,
    ...over,
  };
}

const fakeConfig = {
  provider: 'openai',
  model: 'test-model',
  baseUrl: null,
  apiKey: 'test-key',
  systemPrompt: null,
  isActive: true,
  autoReplyEnabled: false,
  autoReplyMaxPerConversation: 0,
  handoffAgentId: null,
  embeddingsApiKey: null,
} as const;

describe('applyAiChurnScoring', () => {
  it('applies AI risk labels over the heuristic', async () => {
    const c = candidate();
    const { scored, ok } = await applyAiChurnScoring(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fakeConfig as any,
      [c],
      async () => ({
        text: JSON.stringify([
          { contact_id: 'c1', risk: 'high', reason: 'no orders in weeks' },
        ]),
      })
    );
    expect(ok).toBe(true);
    expect(scored[0].risk).toBe('high');
    expect(scored[0].ai_risk).toBe('high');
    expect(scored[0].ai_reason).toBe('no orders in weeks');
    // Heuristic stays visible for audit.
    expect(scored[0].heuristic.risk).toBe(c.heuristic.risk);
  });

  it('falls back to the heuristic when the AI reply is unusable', async () => {
    const c = candidate();
    const { scored, ok, error } = await applyAiChurnScoring(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fakeConfig as any,
      [c],
      async () => ({ text: 'not json at all' })
    );
    expect(ok).toBe(false);
    expect(error).toBeTruthy();
    expect(scored[0].risk).toBe(c.risk);
    expect(scored[0].ai_risk).toBeUndefined();
  });

  it('falls back to the heuristic when the provider throws', async () => {
    const c = candidate();
    const { scored, ok } = await applyAiChurnScoring(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fakeConfig as any,
      [c],
      async () => {
        throw new Error('provider down');
      }
    );
    expect(ok).toBe(false);
    expect(scored[0].risk).toBe(c.risk);
  });
});
