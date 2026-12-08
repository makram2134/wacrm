import { describe, expect, it } from 'vitest';
import {
  buildDealDescriptionSystemPrompt,
  validateDealDescription,
} from './deal-description';

describe('buildDealDescriptionSystemPrompt', () => {
  it('inlines the customer number and the verified price list', () => {
    const prompt = buildDealDescriptionSystemPrompt({
      contactPhone: '03123456789',
      priceListSection: 'TikTok 1000 Likes — Rs 150',
    });
    expect(prompt).toContain('03123456789');
    expect(prompt).toContain('TikTok 1000 Likes — Rs 150');
  });

  it('falls back to an inbox line when no number is on file', () => {
    const prompt = buildDealDescriptionSystemPrompt({ contactPhone: null });
    expect(prompt).toContain('inbox to order');
    expect(prompt).not.toContain('Order: <customer');
  });
});

describe('validateDealDescription', () => {
  const good =
    '🔥 TikTok 1000 Likes — DELIVERED ✅\n' +
    '• Service: TikTok Likes\n' +
    '• Quantity: 1000\n' +
    '• Price: Rs 150\n' +
    '📱 Order: 03123456789';

  it('accepts a grounded description with a verified price and number', () => {
    expect(validateDealDescription(good, [150, 459])).toEqual({
      valid: true,
      problems: [],
    });
  });

  it('rejects an empty description', () => {
    expect(validateDealDescription('   ', [150]).valid).toBe(false);
  });

  it('rejects the DEAL UNCLEAR sentinel as not postable', () => {
    const res = validateDealDescription(
      'DEAL UNCLEAR — the conversation does not state what was ordered.',
      [150],
    );
    expect(res.valid).toBe(false);
    expect(res.problems).toContain('deal_unclear');
  });

  it('rejects a price the store never quoted', () => {
    const res = validateDealDescription(
      good.replace('Rs 150', 'Rs 120'),
      [150, 459],
    );
    expect(res.valid).toBe(false);
    expect(res.problems).toContain('unverified_price:120');
  });

  it('rejects a description whose last line has no contact number', () => {
    const res = validateDealDescription(
      '🔥 TikTok 1000 Likes — DELIVERED ✅\n• Price: Rs 150',
      [150],
    );
    expect(res.valid).toBe(false);
    expect(res.problems).toContain('missing_contact_line');
  });

  it('accepts the inbox fallback as the contact line', () => {
    const res = validateDealDescription(
      good.replace('📱 Order: 03123456789', '📱 Order: inbox to order'),
      [150],
    );
    expect(res.valid).toBe(true);
  });
});
