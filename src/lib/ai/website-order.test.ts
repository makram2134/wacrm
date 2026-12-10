import { describe, it, expect } from 'vitest';
import { parseWebsiteOrder, type WebsiteOrder } from './website-order';
import { PINNED_ON_HANDOFF_FALLBACK } from './auto-reply';

// The store's exact prefilled text (ah-vision-single-page/index.html,
// the `data-order` handler): en-dash header, "x" in the quantity line,
// toLocaleString('en-US') numbers.
const PER_1K_ORDER = [
  'NEW ORDER – AH VISION',
  '----------------------',
  'Service: TikTok USA Real 1k Likes',
  'Guarantee: Lifetime Guaranteed',
  'Quantity: 1k (1 x 1k)',
  'Rate: PKR 950 / 1k',
  'Total: PKR 950',
  '----------------------',
  'Please confirm my order. Thank you!',
].join('\n');

const FLAT_ORDER = [
  'NEW ORDER – AH VISION',
  '----------------------',
  'Service: Canva Pro (1 Month)',
  'Guarantee: No Guarantee',
  'Quantity: 2',
  'Price: PKR 499 each',
  'Total: PKR 998',
  '----------------------',
  'Please confirm my order. Thank you!',
].join('\n');

describe('parseWebsiteOrder', () => {
  it('parses the exact store format (per-1k service)', () => {
    const parsed: WebsiteOrder | null = parseWebsiteOrder(PER_1K_ORDER);
    expect(parsed).toEqual({
      service: 'TikTok USA Real 1k Likes',
      guarantee: 'Lifetime Guaranteed',
      quantity: 1,
      unit: '1k',
      rateRs: 950,
      totalRs: 950,
      rawQuantityLabel: '1k (1 x 1k)',
    });
  });

  it('parses the flat service shape (Price each)', () => {
    const parsed: WebsiteOrder | null = parseWebsiteOrder(FLAT_ORDER);
    expect(parsed).toEqual({
      service: 'Canva Pro (1 Month)',
      guarantee: 'No Guarantee',
      quantity: 2,
      unit: 'each',
      rateRs: 499,
      totalRs: 998,
      rawQuantityLabel: '2',
    });
  });

  it('accepts a hyphen in place of the en-dash header', () => {
    const parsed = parseWebsiteOrder(PER_1K_ORDER.replace('–', '-'));
    expect(parsed).not.toBeNull();
    expect(parsed?.service).toBe('TikTok USA Real 1k Likes');
    expect(parsed?.totalRs).toBe(950);
  });

  it('accepts × in place of x in the quantity line', () => {
    const parsed = parseWebsiteOrder(
      PER_1K_ORDER.replace(
        'Quantity: 1k (1 x 1k)',
        'Quantity: 3k (3 × 1k)'
      ).replace('Total: PKR 950', 'Total: PKR 2,850')
    );
    expect(parsed).toEqual({
      service: 'TikTok USA Real 1k Likes',
      guarantee: 'Lifetime Guaranteed',
      quantity: 3,
      unit: '1k',
      rateRs: 950,
      totalRs: 2850,
      rawQuantityLabel: '3k (3 × 1k)',
    });
  });

  it('tolerates CRLF, leading/trailing blank lines and irregular whitespace', () => {
    const messy = [
      '',
      '   ',
      'NEW ORDER – AH VISION   ',
      '----------------------',
      'Service:    TikTok USA Real 1k Likes',
      'Guarantee:   Lifetime Guaranteed',
      'Quantity:   2k   (2 x 1k)',
      'Rate:   PKR 950   /   1k',
      'Total:   PKR 1,900',
      '----------------------',
      'Please confirm my order. Thank you!  ',
      '',
    ].join('\r\n');
    expect(parseWebsiteOrder(messy)).toEqual({
      service: 'TikTok USA Real 1k Likes',
      guarantee: 'Lifetime Guaranteed',
      quantity: 2,
      unit: '1k',
      rateRs: 950,
      totalRs: 1900,
      rawQuantityLabel: '2k   (2 x 1k)',
    });
  });

  it('echoes a comma-formatted total exactly', () => {
    const order = PER_1K_ORDER.replace(
      'Quantity: 1k (1 x 1k)',
      'Quantity: 2k (2 x 1k)'
    )
      .replace('Rate: PKR 950 / 1k', 'Rate: PKR 1,959 / 1k')
      .replace('Total: PKR 950', 'Total: PKR 3,918');
    const parsed = parseWebsiteOrder(order);
    expect(parsed?.rateRs).toBe(1959);
    expect(parsed?.totalRs).toBe(3918);
  });

  it('keeps the parsed Total even when rate × quantity disagrees with it', () => {
    // A customer edited the prefilled text: 2 × 950 = 1,900, but the
    // Total line says 1,800. The reply echoes Total, never recomputes.
    const edited = PER_1K_ORDER.replace(
      'Quantity: 1k (1 x 1k)',
      'Quantity: 2k (2 x 1k)'
    ).replace('Total: PKR 950', 'Total: PKR 1,800');
    const parsed = parseWebsiteOrder(edited);
    expect(parsed?.quantity).toBe(2);
    expect(parsed?.rateRs).toBe(950);
    expect(parsed?.totalRs).toBe(1800);
  });

  it('rejects ordinary messages that merely mention "new order"', () => {
    expect(
      parseWebsiteOrder('I want to place a new order for TikTok likes')
    ).toBeNull();
    expect(
      parseWebsiteOrder('new order karna hai, TikTok followers chahiye')
    ).toBeNull();
    expect(parseWebsiteOrder('mujhe order karna hai')).toBeNull();
    expect(
      parseWebsiteOrder('TikTok 1000 Likes ka new order confirm kar dein')
    ).toBeNull();
  });

  it('rejects payment-confirmation-shaped messages', () => {
    expect(
      parseWebsiteOrder(
        'Assalam o Alaikum, payment kar di hai, screenshot bhej raha hoon. ' +
          'TikTok 1000 Likes ka order confirm kar dein. JazakAllah'
      )
    ).toBeNull();
    expect(
      parseWebsiteOrder(
        'payment kar di, Rs 950 bhej diye hain, please order confirm karein'
      )
    ).toBeNull();
    // Even a payment message that quotes a total is not a website order.
    expect(
      parseWebsiteOrder(
        'Payment done, Total: PKR 950, order confirm kar dein please'
      )
    ).toBeNull();
  });

  it('rejects the generic AI fallback text', () => {
    expect(parseWebsiteOrder(PINNED_ON_HANDOFF_FALLBACK)).toBeNull();
  });

  it('returns null for malformed order text, never throws', () => {
    // Missing Total line.
    expect(
      parseWebsiteOrder(
        PER_1K_ORDER.split('\n')
          .filter((line) => !line.startsWith('Total:'))
          .join('\n')
      )
    ).toBeNull();
    // Missing Service line.
    expect(
      parseWebsiteOrder(
        PER_1K_ORDER.split('\n')
          .filter((line) => !line.startsWith('Service:'))
          .join('\n')
      )
    ).toBeNull();
    // Missing confirm line.
    expect(
      parseWebsiteOrder(PER_1K_ORDER.split('\n').slice(0, 8).join('\n'))
    ).toBeNull();
    // Missing header.
    expect(
      parseWebsiteOrder(PER_1K_ORDER.split('\n').slice(1).join('\n'))
    ).toBeNull();
    // Unparseable numbers.
    expect(
      parseWebsiteOrder(PER_1K_ORDER.replace('PKR 950 / 1k', 'PKR abc / 1k'))
    ).toBeNull();
    expect(
      parseWebsiteOrder(PER_1K_ORDER.replace('Total: PKR 950', 'Total: PKR --'))
    ).toBeNull();
    expect(
      parseWebsiteOrder(
        PER_1K_ORDER.replace('Quantity: 1k (1 x 1k)', 'Quantity: k (x 1k)')
      )
    ).toBeNull();
    // Quantity counts disagree inside the parens.
    expect(
      parseWebsiteOrder(
        PER_1K_ORDER.replace('Quantity: 1k (1 x 1k)', 'Quantity: 2k (1 x 1k)')
      )
    ).toBeNull();
    // Wrong shape pairing: per-1k quantity with a Price line.
    expect(
      parseWebsiteOrder(
        PER_1K_ORDER.replace('Rate: PKR 950 / 1k', 'Price: PKR 950 each')
      )
    ).toBeNull();
    // Wrong shape pairing: flat quantity with a Rate line.
    expect(
      parseWebsiteOrder(
        FLAT_ORDER.replace('Price: PKR 499 each', 'Rate: PKR 499 / 1k')
      )
    ).toBeNull();
    // Unknown guarantee value.
    expect(
      parseWebsiteOrder(
        PER_1K_ORDER.replace(
          'Guarantee: Lifetime Guaranteed',
          'Guarantee: 30 Days'
        )
      )
    ).toBeNull();
    // Empty / non-string-ish input.
    expect(parseWebsiteOrder('')).toBeNull();
    expect(parseWebsiteOrder('   \n\n  ')).toBeNull();
    expect(parseWebsiteOrder('NEW ORDER – AH VISION')).toBeNull();
  });
});
