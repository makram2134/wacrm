import { describe, expect, it } from 'vitest';
import {
  buildDealDescriptionSystemPrompt,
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
