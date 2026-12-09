import { describe, expect, it } from 'vitest';
import {
  buildDealDescriptionSystemPrompt,
  buildReceiptContextSection,
  DEAL_DESCRIPTION_SYSTEM_PROMPT,
  validateDealDescription,
} from './deal-description';

describe('DEAL_DESCRIPTION_SYSTEM_PROMPT', () => {
  it('inlines the style pack with exact fancy alphabets', () => {
    expect(DEAL_DESCRIPTION_SYSTEM_PROMPT).toContain('STYLE PACK');
    expect(DEAL_DESCRIPTION_SYSTEM_PROMPT).toContain('fancy-fonts.com');
    // Bold alphabet, exact characters from the site.
    expect(DEAL_DESCRIPTION_SYSTEM_PROMPT).toContain(
      '𝐀𝐁𝐂𝐃𝐄𝐅𝐆𝐇𝐈𝐉𝐊𝐋𝐌𝐍𝐎𝐏𝐐𝐑𝐒𝐓𝐔𝐕𝐖𝐗𝐘𝐙',
    );
    expect(DEAL_DESCRIPTION_SYSTEM_PROMPT).toContain('Double Struck');
    expect(DEAL_DESCRIPTION_SYSTEM_PROMPT).toContain('Circled');
  });

  it('instructs WhatsApp bold/italic formatting and the business footer', () => {
    expect(DEAL_DESCRIPTION_SYSTEM_PROMPT).toContain('*asterisks*');
    expect(DEAL_DESCRIPTION_SYSTEM_PROMPT).toContain('Order on WhatsApp');
    expect(DEAL_DESCRIPTION_SYSTEM_PROMPT).toContain(
      "never put the customer's number here",
    );
  });

  it('keeps the grounding rules and the DEAL UNCLEAR sentinel', () => {
    expect(DEAL_DESCRIPTION_SYSTEM_PROMPT).toContain(
      'Never invent a service',
    );
    expect(DEAL_DESCRIPTION_SYSTEM_PROMPT).toContain('DEAL UNCLEAR');
  });
});

describe('buildDealDescriptionSystemPrompt', () => {
  it('inlines the business number and the verified price list', () => {
    const prompt = buildDealDescriptionSystemPrompt({
      businessPhone: '+92 305 6611551',
      priceListSection: 'TikTok 1000 Likes — Rs 150',
    });
    expect(prompt).toContain('+92 305 6611551');
    expect(prompt).toContain('TikTok 1000 Likes — Rs 150');
    expect(prompt).not.toContain('Customer WhatsApp number');
  });

  it('falls back to an inbox line when no business number is on file', () => {
    const prompt = buildDealDescriptionSystemPrompt({ businessPhone: null });
    expect(prompt).toContain('inbox to order');
    expect(prompt).not.toContain('Order: <business');
  });
});

describe('validateDealDescription', () => {
  // Shape example only (real Rs 150 TikTok case): stylish title in a
  // fancy alphabet, divider, WhatsApp-bold details, business footer.
  const good =
    '🔥 𝐓𝐢𝐤𝐓𝐨𝐤 1000 𝐋𝐢𝐤𝐞𝐬 — 𝐃𝐄𝐋𝐈𝐕𝐄𝐑𝐄𝐃 ✅\n' +
    '━━ ✦ ━━━━━━━━\n' +
    '• Service: *TikTok Likes*\n' +
    '• Quantity: 1000\n' +
    '• Price: *Rs 150*\n' +
    '📱 Order on WhatsApp: +92 305 6611551';

  it('accepts a stylish description with a verified price and business footer', () => {
    expect(validateDealDescription(good, [150, 459])).toEqual({
      valid: true,
      problems: [],
    });
  });

  it('accepts the local form of the business number on the footer', () => {
    const local = good.replace('+92 305 6611551', '03056611551');
    expect(validateDealDescription(local, [150])).toEqual({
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
      '🔥 𝐓𝐢𝐤𝐓𝐨𝐤 1000 𝐋𝐢𝐤𝐞𝐬 — 𝐃𝐄𝐋𝐈𝐕𝐄𝐑𝐄𝐃 ✅\n• Price: *Rs 150*',
      [150],
    );
    expect(res.valid).toBe(false);
    expect(res.problems).toContain('missing_contact_line');
  });

  it('accepts the inbox fallback as the contact line', () => {
    const res = validateDealDescription(
      good.replace(
        '📱 Order on WhatsApp: +92 305 6611551',
        '📱 Order: inbox to order',
      ),
      [150],
    );
    expect(res.valid).toBe(true);
  });
});

describe('buildReceiptContextSection — receipt grounding (Defect 1)', () => {
  it('states a consistent linked order as authoritative', () => {
    const section = buildReceiptContextSection({
      linkedOrder: {
        serviceName: 'TikTok 1000 Likes',
        quantity: 1000,
        unitPriceRs: 150,
        totalRs: 150,
      },
      receipt: { amountRs: 150 },
    });
    expect(section).toContain('Describe THAT deal');
    expect(section).toContain(
      'do not substitute another service or price',
    );
    expect(section).toContain('TikTok 1000 Likes');
    expect(section).toContain('quantity 1000');
    expect(section).toContain('Rs 150');
  });

  it('anchors on the receipt amount and time, not later deals', () => {
    const section = buildReceiptContextSection({
      receipt: {
        amountRs: 150,
        sentAt: '2026-12-08T12:53:11.000Z',
      },
    });
    expect(section).toContain(
      'The payment receipt for this description shows Rs 150 — the description\'s price MUST be Rs 150.',
    );
    expect(section).toContain(
      'Describe the deal that was finalized around when this payment was sent (2026-12-08 12:53 UTC), not deals discussed later in the conversation.',
    );
  });

  it('warns off an inconsistent linked order and never states it as authoritative', () => {
    const section = buildReceiptContextSection({
      linkedOrder: {
        serviceName: 'Cheapest TikTok 1000 View',
        quantity: 1,
        unitPriceRs: 50,
        totalRs: 50,
      },
      receipt: {
        amountRs: 150,
        orderInconsistent: true,
        inconsistencyReason:
          'the linked order total does not match the receipt amount',
      },
    });
    expect(section).toContain('flagged for review');
    expect(section).toContain('do NOT use its service or price');
    expect(section).toContain(
      'the linked order total does not match the receipt amount',
    );
    expect(section).not.toContain('Describe THAT deal');
    expect(section).not.toContain('Cheapest TikTok 1000 View');
    expect(section).not.toContain('Rs 50');
  });

  it('returns empty when there is no receipt context', () => {
    expect(buildReceiptContextSection({})).toBe('');
    expect(
      buildReceiptContextSection({ linkedOrder: null, receipt: null }),
    ).toBe('');
  });
});

describe('buildDealDescriptionSystemPrompt — receipt grounding (Defect 1)', () => {
  it('appends the linked order and receipt amount to the prompt', () => {
    const prompt = buildDealDescriptionSystemPrompt({
      businessPhone: '+92 305 6611551',
      linkedOrder: {
        serviceName: 'TikTok 1000 Likes',
        quantity: 1000,
        unitPriceRs: 150,
        totalRs: 150,
      },
      receipt: { amountRs: 150, sentAt: '2026-12-08T12:53:11.000Z' },
    });
    expect(prompt).toContain('RECEIPT CONTEXT');
    expect(prompt).toContain('TikTok 1000 Likes');
    expect(prompt).toContain('Rs 150');
    expect(prompt).toContain('2026-12-08');
  });

  it('regression: views-talk tail + Rs 150 receipt anchors on the receipt (Dental Clinic, Dec 8 2026)', () => {
    // Real shape: the conversation ends in Dec 9 views talk
    // ("ye wala de do" + a new link), but the receipt paid for
    // the Dec 8 likes deal. The prompt must anchor on the
    // receipt's time and amount, never on the later views talk.
    const prompt = buildDealDescriptionSystemPrompt({
      businessPhone: '+92 305 6611551',
      receipt: {
        amountRs: 150,
        sentAt: '2026-12-08T12:53:11.000Z',
        orderInconsistent: true,
        inconsistencyReason:
          'The payment screenshot shows Rs 150 but Cheapest TikTok 1000 View × 1 is Rs 50 at the verified price.',
      },
    });
    expect(prompt).toContain('Rs 150');
    expect(prompt).toContain('2026-12-08');
    expect(prompt).toContain('flagged for review');
    expect(prompt).toContain('do NOT use its service or price');
    expect(prompt).not.toContain('Describe THAT deal');
    // The review reason itself quotes the linked service name
    // inside the warning — that is fine. What must NOT appear is
    // the order stated as authoritative ("Linked order: ...").
    expect(prompt).not.toContain('Linked order:');
  });

  it('keeps the prompt unchanged when no receipt context is given', () => {
    const prompt = buildDealDescriptionSystemPrompt({
      businessPhone: '+92 305 6611551',
    });
    expect(prompt).not.toContain('RECEIPT CONTEXT');
  });
});

describe('validateDealDescription — expected receipt amount (Defect 1)', () => {
  const good =
    '🔥 𝐓𝐢𝐤𝐓𝐨𝐤 1000 𝐋𝐢𝐤𝐞𝐬 — 𝐃𝐄𝐋𝐈𝐕𝐄𝐑𝐄𝐃 ✅\n' +
    '━━ ✦ ━━━━━━━━\n' +
    '• Service: *TikTok Likes*\n' +
    '• Quantity: 1000\n' +
    '• Price: *Rs 150*\n' +
    '📱 Order on WhatsApp: +92 305 6611551';
  const wrongDeal = good
    .replace('TikTok 1000 Likes', 'TikTok 10000 Views')
    .replace('TikTok Likes', 'TikTok Views')
    .replace('Rs 150', 'Rs 500');

  it('flags a description priced Rs 500 when the receipt shows Rs 150', () => {
    const res = validateDealDescription(wrongDeal, [150, 500], 150);
    expect(res.valid).toBe(false);
    expect(res.problems).toContain('price_mismatch_proof:500');
  });

  it('accepts a description priced at the receipt amount', () => {
    expect(validateDealDescription(good, [150, 500], 150)).toEqual({
      valid: true,
      problems: [],
    });
  });

  it('behaves exactly as before when no expected amount is given', () => {
    // Rs 500 is a verified tier, so without a receipt amount it
    // passes — the receipt amount is what makes it the wrong deal.
    expect(validateDealDescription(wrongDeal, [150, 500])).toEqual({
      valid: true,
      problems: [],
    });
    expect(validateDealDescription(good, [150, 500])).toEqual({
      valid: true,
      problems: [],
    });
    // And the existing verified-list check is untouched.
    const res = validateDealDescription(
      good.replace('Rs 150', 'Rs 120'),
      [150, 500],
    );
    expect(res.valid).toBe(false);
    expect(res.problems).toContain('unverified_price:120');
  });
});
