import { describe, it, expect } from 'vitest';

import { FALLBACK_PRICES } from '@/lib/store-prices';
import {
  validateDealInput,
  validateDealPrice,
  type DealCreateInput,
} from './service';

function baseInput(overrides: Partial<DealCreateInput> = {}): DealCreateInput {
  return {
    title: 'TikTok Followers Special',
    description: '1K TikTok followers at a special price this week.',
    serviceName: 'TikTok 1000 Followers',
    serviceCategory: 'TikTok',
    priceRs: 2499,
    templateName: 'ah_vision_offer',
    ...overrides,
  };
}

describe('validateDealPrice', () => {
  it('accepts a verified store price for the service', () => {
    const r = validateDealPrice(FALLBACK_PRICES, 'TikTok 1000 Followers', 2499);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.entry.name).toBe('TikTok 1000 Followers');
  });

  it('accepts any verified tier price (synthetic tiers)', () => {
    // Followers is single-tier (Rs 2499) since 2026-12-11; pin the
    // any-tier logic with a synthetic multi-tier entry.
    const tiered = [
      { category: 'TikTok', name: 'Synthetic Tiered Service', prices: [400, 600] },
    ];
    expect(validateDealPrice(tiered, 'Synthetic Tiered Service', 600).ok).toBe(true);
    expect(validateDealPrice(tiered, 'Synthetic Tiered Service', 400).ok).toBe(true);
  });

  it('rejects an invented price, naming the verified ones', () => {
    const r = validateDealPrice(FALLBACK_PRICES, 'TikTok 1000 Followers', 100);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/2499/);
  });

  it('rejects a service that is not in the store list', () => {
    const r = validateDealPrice(FALLBACK_PRICES, 'Netflix Premium 4K', 999);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/not in the verified store price list/);
  });

  it('allows a null price (price shown via the store, not the deal)', () => {
    expect(validateDealPrice(FALLBACK_PRICES, 'TikTok 1000 Followers', null).ok).toBe(true);
  });
});

describe('validateDealInput', () => {
  it('accepts a complete deal', () => {
    expect(validateDealInput(baseInput())).toEqual([]);
  });

  it('requires title, description, service and template', () => {
    const errors = validateDealInput(
      baseInput({ title: ' ', description: '', serviceName: '', templateName: '' }),
    );
    expect(errors).toEqual(
      expect.arrayContaining([
        'Deal title is required.',
        'Deal description is required.',
        'Service is required.',
        expect.stringContaining('approved WhatsApp template'),
      ]),
    );
  });

  it('caps images and videos and rejects bad media URLs', () => {
    const errors = validateDealInput(
      baseInput({
        imageUrls: Array.from({ length: 6 }, (_, i) => `https://example.com/${i}.jpg`),
        videoUrls: ['not-a-url'],
      }),
    );
    expect(errors).toEqual(
      expect.arrayContaining([expect.stringContaining('At most 5 images'), expect.stringContaining('Invalid media URL')]),
    );
  });
});
