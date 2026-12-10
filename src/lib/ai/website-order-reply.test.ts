import { describe, it, expect } from 'vitest';
import {
  buildWebsiteOrderReply,
  formatWebsiteOrderPaymentDetails,
  WEBSITE_ORDER_PAYMENT_PENDING_LINE,
} from './website-order-reply';
import { parseWebsiteOrder, type WebsiteOrder } from './website-order';
import type { PaymentSettings } from '@/lib/payments/settings';
import { PINNED_ON_HANDOFF_FALLBACK, STORE_WEBSITE_URL } from './auto-reply';

// The store's exact prefilled text (same fixture as website-order.test.ts).
const PER_1K_ORDER_TEXT = [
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

const FLAT_ORDER_TEXT = [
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

const SETTINGS: PaymentSettings = {
  account_id: 'acct-1',
  jazzcash_number: '03001234567',
  easypaisa_number: '03007654321',
  jazzcash_link: null,
  easypaisa_link: null,
};

const SETTINGS_WITH_LINKS: PaymentSettings = {
  account_id: 'acct-1',
  jazzcash_number: '03001234567',
  easypaisa_number: null,
  jazzcash_link: 'https://example.test/jazzcash',
  easypaisa_link: null,
};

function parsed(text: string): WebsiteOrder {
  const order = parseWebsiteOrder(text);
  if (!order) throw new Error('fixture did not parse');
  return order;
}

describe('buildWebsiteOrderReply — exact reply text', () => {
  it('confirms a per-1k order with the parsed service, quantity label and total', () => {
    expect(buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), SETTINGS)).toBe(
      'Assalam-o-Alaikum! Aapka order confirm hai — TikTok USA Real 1k Likes, Quantity: 1k (1 x 1k), Total: PKR 950. ' +
        'Main aapko payment details bhej rahi hoon:\n' +
        'JazzCash: 03001234567\n' +
        'Easypaisa: 03007654321\n' +
        'Payment kar dein aur payment ka screenshot bhej dein, aur apni link bhi de dein taake aapka order start kar dein. Shukriya!'
    );
  });

  it('confirms a flat order and echoes its total, never a recomputed one', () => {
    // Total 998 = 2 x 499; the reply echoes the parsed total as-is.
    const reply = buildWebsiteOrderReply(parsed(FLAT_ORDER_TEXT), SETTINGS);
    expect(reply).toContain(
      'Aapka order confirm hai — Canva Pro (1 Month), Quantity: 2, Total: PKR 998.'
    );
    expect(reply).toContain('JazzCash: 03001234567');
  });

  it('formats a thousands total the way the store does (2,850, not 2850)', () => {
    const order = parsed(
      PER_1K_ORDER_TEXT.replace(
        'Quantity: 1k (1 x 1k)',
        'Quantity: 3k (3 × 1k)'
      ).replace('Total: PKR 950', 'Total: PKR 2,850')
    );
    expect(buildWebsiteOrderReply(order, SETTINGS)).toContain(
      'Quantity: 3k (3 × 1k), Total: PKR 2,850.'
    );
  });

  it('asks for the payment screenshot and the service link', () => {
    const reply = buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), SETTINGS);
    expect(reply).toContain('payment ka screenshot bhej dein');
    expect(reply).toContain('apni link bhi de dein');
    expect(reply).toContain('taake aapka order start kar dein');
  });

  it('never contains a generic re-ask or a website link', () => {
    const reply = buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), SETTINGS);
    expect(reply).not.toMatch(/kya chahiye/i);
    expect(reply).not.toContain('kya madad kar sakta hoon');
    expect(reply).not.toContain(STORE_WEBSITE_URL);
    expect(reply).not.toContain('ah-vision-store.vercel.app');
    expect(reply).not.toBe(PINNED_ON_HANDOFF_FALLBACK);
  });

  it('includes payment links in the marketing FAQ shape when configured', () => {
    const reply = buildWebsiteOrderReply(
      parsed(PER_1K_ORDER_TEXT),
      SETTINGS_WITH_LINKS
    );
    expect(reply).toContain('JazzCash: 03001234567');
    expect(reply).toContain('JazzCash link: https://example.test/jazzcash');
  });

  it('with no payment details configured, says the team will send them — and never asks the customer to pay with no details to pay to', () => {
    const reply = buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), null);
    expect(reply).toContain(WEBSITE_ORDER_PAYMENT_PENDING_LINE);
    expect(reply).not.toContain('JazzCash:');
    expect(reply).not.toContain('Easypaisa:');
    expect(reply).not.toContain('Main aapko payment details bhej rahi hoon');
    // The order confirmation + link ask still stand, but there is
    // no payment ask at all — asking to pay with no details was
    // the live contradiction.
    expect(reply).toContain('Aapka order confirm hai');
    expect(reply).not.toContain('Payment kar dein');
    expect(reply).not.toContain('screenshot');
    expect(reply).toContain('Apni link bhi de dein');
  });

  it('with no payment details configured, the no-details reply text is exact', () => {
    expect(buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), null)).toBe(
      'Assalam-o-Alaikum! Aapka order confirm hai — TikTok USA Real 1k Likes, Quantity: 1k (1 x 1k), Total: PKR 950. ' +
        'Payment details hamari team aapko jald bhej degi. ' +
        'Apni link bhi de dein taake aapka order start kar dein. Shukriya!'
    );
  });

  it('with an all-null settings row, also falls back to the pending line', () => {
    const reply = buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), {
      account_id: 'acct-1',
      jazzcash_number: null,
      easypaisa_number: null,
      jazzcash_link: null,
      easypaisa_link: null,
    });
    expect(reply).toContain(WEBSITE_ORDER_PAYMENT_PENDING_LINE);
    expect(reply).not.toContain('JazzCash:');
  });
});

describe('buildWebsiteOrderReply — locked payment block (primary source)', () => {
  // Fake numbers only — never a real account number.
  const LOCKED = 'JazzCash: 03001234567\nEasyPaisa: 03007654321';
  const LOCKED_DASHED = 'JazzCash: 0586-111111111';

  it('uses the locked block when present', () => {
    const reply = buildWebsiteOrderReply(
      parsed(PER_1K_ORDER_TEXT),
      null,
      LOCKED
    );
    expect(reply).toContain('JazzCash: 03001234567');
    expect(reply).toContain('EasyPaisa: 03007654321');
    expect(reply).toContain('Main aapko payment details bhej rahi hoon');
    expect(reply).toContain('Payment kar dein');
    expect(reply).toContain('payment ka screenshot bhej dein');
    expect(reply).toContain('apni link bhi de dein');
  });

  it('locked details beat payment_settings when both are present', () => {
    const reply = buildWebsiteOrderReply(
      parsed(PER_1K_ORDER_TEXT),
      {
        account_id: 'acct-1',
        jazzcash_number: '03009998888',
        easypaisa_number: '03007776666',
        jazzcash_link: null,
        easypaisa_link: null,
      },
      LOCKED
    );
    expect(reply).toContain('JazzCash: 03001234567');
    expect(reply).toContain('EasyPaisa: 03007654321');
    expect(reply).not.toContain('03009998888');
    expect(reply).not.toContain('03007776666');
  });

  it('settings only: null, empty and whitespace-only locked details all fall back to payment_settings, unchanged', () => {
    for (const locked of [null, undefined, '', '   ']) {
      const reply = buildWebsiteOrderReply(
        parsed(PER_1K_ORDER_TEXT),
        SETTINGS,
        locked
      );
      expect(reply).toContain('JazzCash: 03001234567');
      expect(reply).toContain('Easypaisa: 03007654321');
      expect(reply).toContain('Payment kar dein');
    }
  });

  it('both empty: pending line + link ask, no payment ask and no screenshot ask', () => {
    for (const locked of [null, undefined, '', '  ']) {
      const reply = buildWebsiteOrderReply(
        parsed(PER_1K_ORDER_TEXT),
        null,
        locked
      );
      expect(reply).toContain(WEBSITE_ORDER_PAYMENT_PENDING_LINE);
      expect(reply).toContain('Apni link bhi de dein');
      expect(reply).toContain('taake aapka order start kar dein');
      expect(reply).not.toContain('Payment kar dein');
      expect(reply).not.toContain('screenshot');
      expect(reply).not.toContain('Main aapko payment details bhej rahi hoon');
    }
  });

  it('REGRESSION: any reply that asks the customer to pay must also contain an account-number-like digit run (≥10 digits, dashes allowed)', () => {
    // One digit run of ≥10 digits, with dashes allowed between digits.
    const ACCOUNT_NUMBER_RUN = /\d(?:-?\d){9,}/;
    const replies = [
      // Locked details.
      buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), null, LOCKED),
      // Locked details with a dashed number.
      buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), null, LOCKED_DASHED),
      // Locked beats settings.
      buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), SETTINGS, LOCKED),
      // Settings only.
      buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), SETTINGS),
      buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), SETTINGS, null),
      buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), SETTINGS, ''),
      // Neither source — must not ask to pay at all.
      buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), null),
      buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), null, null),
      buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), null, ''),
      // Flat order, both sources.
      buildWebsiteOrderReply(parsed(FLAT_ORDER_TEXT), SETTINGS, LOCKED),
      buildWebsiteOrderReply(parsed(FLAT_ORDER_TEXT), null),
    ];
    for (const reply of replies) {
      if (reply.includes('Payment kar dein')) {
        expect(reply).toMatch(ACCOUNT_NUMBER_RUN);
      }
    }
    // And the no-details replies genuinely carry no payment ask.
    expect(
      buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), null)
    ).not.toContain('Payment kar dein');
  });

  it('the order echo (service, quantity, total) is identical in all variants', () => {
    const echo =
      'Aapka order confirm hai — TikTok USA Real 1k Likes, Quantity: 1k (1 x 1k), Total: PKR 950.';
    expect(
      buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), null, LOCKED)
    ).toContain(echo);
    expect(
      buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), SETTINGS)
    ).toContain(echo);
    expect(buildWebsiteOrderReply(parsed(PER_1K_ORDER_TEXT), null)).toContain(
      echo
    );
  });
});

describe('formatWebsiteOrderPaymentDetails', () => {
  it('renders numbers and links in the marketing FAQ order', () => {
    expect(
      formatWebsiteOrderPaymentDetails({
        account_id: 'acct-1',
        jazzcash_number: '03001234567',
        easypaisa_number: '03007654321',
        jazzcash_link: 'https://example.test/jc',
        easypaisa_link: 'https://example.test/ep',
      })
    ).toBe(
      'JazzCash: 03001234567\n' +
        'JazzCash link: https://example.test/jc\n' +
        'Easypaisa: 03007654321\n' +
        'Easypaisa link: https://example.test/ep'
    );
  });

  it('returns null when nothing is configured', () => {
    expect(formatWebsiteOrderPaymentDetails(null)).toBeNull();
    expect(
      formatWebsiteOrderPaymentDetails({
        account_id: 'acct-1',
        jazzcash_number: null,
        easypaisa_number: null,
        jazzcash_link: null,
        easypaisa_link: null,
      })
    ).toBeNull();
  });
});
