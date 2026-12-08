import { describe, it, expect } from 'vitest';

import {
  buildReferralLink,
  computeAffiliateSummaries,
} from './affiliates';

describe('buildReferralLink', () => {
  it('builds a wa.me share link carrying the code', () => {
    const link = buildReferralLink('AH-3F9A2C');
    expect(link.startsWith('https://wa.me/?text=')).toBe(true);
    expect(decodeURIComponent(link)).toContain('AH-3F9A2C');
  });

  it('uses a caller-supplied message when given', () => {
    const link = buildReferralLink('AH-3F9A2C', 'Use code AH-3F9A2C!');
    expect(decodeURIComponent(link)).toBe(
      'https://wa.me/?text=Use code AH-3F9A2C!'
    );
  });
});

const contacts = [
  { id: 'referrer-1', name: 'Ayesha', phone: '923001111111' },
  { id: 'referred-1', name: 'Bilal', phone: '923002222222' },
  { id: 'referred-2', name: 'Chanda', phone: '923003333333' },
  { id: 'referrer-2', name: 'Danish', phone: '923004444444' },
];

describe('computeAffiliateSummaries', () => {
  it('groups referrals by referrer with referred customers and order stats', () => {
    const summaries = computeAffiliateSummaries(
      [
        {
          referrer_contact_id: 'referrer-1',
          referred_contact_id: 'referred-1',
          referral_code: 'AH-AAAAAA',
          status: 'rewarded',
          discount_rs: 150,
          created_at: '2026-12-01T00:00:00.000Z',
        },
        {
          referrer_contact_id: 'referrer-1',
          referred_contact_id: 'referred-2',
          referral_code: 'AH-AAAAAA',
          status: 'pending',
          discount_rs: 0,
          created_at: '2026-12-02T00:00:00.000Z',
        },
      ],
      [
        {
          contact_id: 'referred-1',
          total_rs: 500,
          status: 'delivered',
          created_at: '2026-12-03T00:00:00.000Z',
        },
        {
          contact_id: 'referred-1',
          total_rs: 999,
          status: 'cancelled',
          created_at: '2026-12-04T00:00:00.000Z',
        },
        {
          contact_id: 'referred-2',
          total_rs: 250,
          status: 'payment_done',
          created_at: '2026-12-05T00:00:00.000Z',
        },
      ],
      contacts
    );

    expect(summaries).toHaveLength(1);
    const [affiliate] = summaries;
    expect(affiliate.name).toBe('Ayesha');
    expect(affiliate.referral_code).toBe('AH-AAAAAA');
    expect(affiliate.referral_link).toContain('AH-AAAAAA');
    expect(affiliate.referred_count).toBe(2);
    expect(affiliate.rewarded_count).toBe(1);
    expect(affiliate.total_discount_rs).toBe(150);
    // Cancelled order excluded: 500 + 250 only.
    expect(affiliate.referred_orders).toBe(2);
    expect(affiliate.referred_revenue_rs).toBe(750);
    expect(affiliate.referred).toHaveLength(2);
    expect(affiliate.referred[0].orders).toBe(1);
    expect(affiliate.referred[0].revenue_rs).toBe(500);
  });

  it('returns no affiliate for a contact with no referrals', () => {
    const summaries = computeAffiliateSummaries([], [], contacts);
    expect(summaries).toEqual([]);
  });

  it('sorts by referred count then revenue', () => {
    const summaries = computeAffiliateSummaries(
      [
        {
          referrer_contact_id: 'referrer-2',
          referred_contact_id: 'referred-1',
          referral_code: 'AH-BBBBBB',
          status: 'pending',
          discount_rs: 0,
          created_at: '2026-12-01T00:00:00.000Z',
        },
        {
          referrer_contact_id: 'referrer-1',
          referred_contact_id: 'referred-1',
          referral_code: 'AH-AAAAAA',
          status: 'pending',
          discount_rs: 0,
          created_at: '2026-12-01T00:00:00.000Z',
        },
        {
          referrer_contact_id: 'referrer-1',
          referred_contact_id: 'referred-2',
          referral_code: 'AH-AAAAAA',
          status: 'pending',
          discount_rs: 0,
          created_at: '2026-12-01T00:00:00.000Z',
        },
      ],
      [],
      contacts
    );
    expect(summaries.map((s) => s.referrer_contact_id)).toEqual([
      'referrer-1',
      'referrer-2',
    ]);
  });
});
