import { describe, it, expect } from 'vitest';

import {
  INCLUDE_THRESHOLD,
  dealKeywords,
  rankDealCandidates,
  scoreCustomerForDeal,
  type DealCandidate,
  type DealInput,
} from './relevance';

const DEAL: DealInput = {
  title: 'TikTok Followers Special',
  description: '1K TikTok followers at a special price.',
  serviceName: 'TikTok 1000 Followers',
  serviceCategory: 'TikTok',
};

function candidate(overrides: Partial<DealCandidate> = {}): DealCandidate {
  return {
    contactId: 'c1',
    name: 'Ayesha',
    phone: '+14155550101',
    ...overrides,
  };
}

describe('dealKeywords', () => {
  it('derives keywords from service, category, title and extras', () => {
    const kw = dealKeywords(DEAL);
    expect(kw).toEqual(expect.arrayContaining(['tiktok', 'followers', 'special']));
    expect(kw).toContain('tiktok 1000 followers');
  });
});

describe('scoreCustomerForDeal', () => {
  it('includes a past buyer of the same service with a high score', () => {
    const r = scoreCustomerForDeal(
      candidate({
        orders: [{ serviceName: 'TikTok 1000 Followers', serviceCategory: 'TikTok', status: 'delivered' }],
      }),
      DEAL,
    );
    expect(r.included).toBe(true);
    expect(r.score).toBeGreaterThanOrEqual(50);
    expect(r.reasons.join(' ')).toMatch(/Purchased similar service/);
    expect(r.exclusionReason).toBeNull();
  });

  it('includes a customer who asked about the service in chat', () => {
    const r = scoreCustomerForDeal(
      candidate({
        messages: [
          { text: 'tiktok followers kitne ke hain? mujhe 1000 followers chahiye', senderType: 'customer' },
        ],
      }),
      DEAL,
    );
    expect(r.included).toBe(true);
    expect(r.reasons.join(' ')).toMatch(/Asked about this service/);
  });

  it('includes a customer with a matching label', () => {
    const r = scoreCustomerForDeal(candidate({ tags: ['TikTok Customer'] }), DEAL);
    expect(r.included).toBe(true);
    expect(r.score).toBeGreaterThanOrEqual(20);
  });

  it('excludes a customer with no signal at all', () => {
    const r = scoreCustomerForDeal(
      candidate({
        messages: [{ text: 'hello, good morning', senderType: 'customer' }],
        lastInboundAt: new Date(Date.now() - 200 * 86_400_000).toISOString(),
      }),
      DEAL,
    );
    expect(r.included).toBe(false);
    expect(r.exclusionReason).toMatch(/No signal/);
  });

  it('excludes blocked, opted-out and phoneless customers even with a purchase', () => {
    const buyer = {
      orders: [{ serviceName: 'TikTok 1000 Followers', serviceCategory: 'TikTok', status: 'delivered' }],
    };
    expect(scoreCustomerForDeal(candidate({ ...buyer, isBlocked: true }), DEAL).exclusionReason).toMatch(/blocked/);
    expect(scoreCustomerForDeal(candidate({ ...buyer, optedOut: true }), DEAL).exclusionReason).toMatch(/opted out/);
    expect(scoreCustomerForDeal(candidate({ ...buyer, phone: null }), DEAL).exclusionReason).toMatch(/phone/);
  });

  it('excludes a customer who said stop / not interested', () => {
    const r = scoreCustomerForDeal(
      candidate({
        orders: [{ serviceName: 'TikTok 1000 Followers', serviceCategory: 'TikTok', status: 'delivered' }],
        messages: [{ text: 'please stop messaging me, not interested', senderType: 'customer' }],
      }),
      DEAL,
    );
    expect(r.included).toBe(false);
    expect(r.exclusionReason).toMatch(/asked not to be messaged/);
  });

  it('does not include a repeat buyer of an unrelated service alone', () => {
    const r = scoreCustomerForDeal(
      candidate({
        orders: [{ serviceName: 'Canva Pro (1 Year)', serviceCategory: 'Canva', status: 'delivered' }],
      }),
      DEAL,
    );
    expect(r.included).toBe(false);
    expect(r.score).toBeLessThan(INCLUDE_THRESHOLD);
  });

  it('a same-category purchase counts as similar', () => {
    const r = scoreCustomerForDeal(
      candidate({
        orders: [{ serviceName: 'TikTok 1000 Likes', serviceCategory: 'TikTok', status: 'delivered' }],
      }),
      DEAL,
    );
    expect(r.included).toBe(true);
  });
});

describe('rankDealCandidates', () => {
  it('orders included first by score, irrelevant last', () => {
    const ranked = rankDealCandidates(
      [
        candidate({ contactId: 'irrelevant', name: 'Zed', messages: [{ text: 'hi', senderType: 'customer' }] }),
        candidate({
          contactId: 'buyer',
          name: 'Buyer',
          orders: [{ serviceName: 'TikTok 1000 Followers', serviceCategory: 'TikTok', status: 'delivered' }],
        }),
        candidate({
          contactId: 'asker',
          name: 'Asker',
          messages: [{ text: 'tiktok followers price?', senderType: 'customer' }],
        }),
      ],
      DEAL,
    );
    expect(ranked[0].contactId).toBe('buyer');
    expect(ranked[1].contactId).toBe('asker');
    expect(ranked[2].contactId).toBe('irrelevant');
    expect(ranked[2].included).toBe(false);
  });
});
