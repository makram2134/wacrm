import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiConfig, ChatMessage } from './types';
import {
  buildDealDescriptionSystemPrompt,
  buildReceiptContextSection,
  DEAL_DESCRIPTION_SYSTEM_PROMPT,
  generateDealDescription,
  validateDealDescription,
} from './deal-description';

const g = vi.hoisted(() => ({ generateReply: vi.fn() }));

vi.mock('./generate', () => ({ generateReply: g.generateReply }));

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

describe('generateDealDescription — live FAIL 1 end-to-end of inputs (Dental Clinic, Dec 2026)', () => {
  const config: AiConfig = {
    provider: 'openai_compatible',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://example.test/v1beta/openai/',
    apiKey: 'key',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
  };

  // The real pre-receipt turns for conversation
  // d53a226e-fb03-4d1a-98aa-0bbfd81b19bc, verbatim from the DB,
  // as the receipt-windowed context returns them (trailing
  // assistant turn trimmed, so the last turn is the customer's
  // 12:50 message). The linked order for this receipt is the
  // inconsistent 4ad51ec3 (Cheapest TikTok 1000 View, Rs 50,
  // needs_review) — it is NOT passed as linkedOrder.
  const WINDOWED_MESSAGES: ChatMessage[] = [
    { role: 'user', content: '۔' },
    {
      role: 'assistant',
      content:
        'وعلیکم السلام Brother! 👋 Sir Ali کی طرف سے ویلکم۔ بتائیے، کس سروس کے حوالے سے معلومات چاہیے؟ 😊',
    },
    { role: 'user', content: 'ٹیک ٹوک' },
    {
      role: 'assistant',
      content:
        'ٹیک ٹوک کے حوالے سے کون سی سروس چاہیے؟ ہمارے پاس فالوورز، لائکس، ویوز اور مونیٹائزیشن کی سروسز دستیاب ہیں۔ 😊',
    },
    { role: 'assistant', content: '?' },
    { role: 'user', content: 'لایکس' },
    {
      role: 'assistant',
      content:
        'ٹیک ٹوک کے 1000 لائکس (Low Quality) صرف *Rs 150* میں دستیاب ہیں، اور عام 1000 لائکس *Rs 150* کے ہیں۔ آپ کو کتنے لائکس چاہیے؟ 😊',
    },
    { role: 'user', content: '1000' },
    {
      role: 'assistant',
      content:
        '1000 TikTok Likes ki price *Rs 150* hai. Order confirm karne ke liye payment details share kar doon? 😊',
    },
    { role: 'user', content: 'ایزی پیسہ' },
    {
      role: 'assistant',
      content:
        '✨ **OFFICIAL PAYMENT DETAILS** ✨\n\n👤 **Account Holder Name:** Ali Hasnain\n\n📱 **1. JazzCash**\n- Account Name: Ali Hasnain\n- Account Number: 03056611551\n\n💚 **2. EasyPaisa**\n- Account Name: Ali Hasnain\n- Account Number: 03056611551\n\n🏦 **3. UBL Bank**\n- Account Name: Ali Hasnain\n- Account Number: 0586-393679146\n\n💳 **4. SadaPay**\n- Account Name: Ali Hasnain\n- Account Number: 03056611551',
    },
    { role: 'user', content: 'یار ایک بات پوچ لو' },
    {
      role: 'assistant',
      content: 'جی بالکل Brother! پوچھیں، کیا پوچھنا چاہتے ہیں؟ 😊',
    },
    { role: 'user', content: 'یار پراڈ تو نہیں کرتے' },
    {
      role: 'assistant',
      content:
        'جی نہیں Brother! ہماری سروسز بالکل حلال اور محفوظ ہیں۔ آپ بے فکر ہو کر آرڈر کر سکتے ہیں، پوری ایمانداری کے ساتھ کام کیا جاتا ہے 😊',
    },
    {
      role: 'user',
      content: 'اگر پیمنٹ بیجدیا پر ویڈیو شیر کرے اپکو پر آپ آگے لیکر جایگے',
    },
  ];

  // What the model actually saw live (the unwindowed recent
  // tail): three dots, no service, no price.
  const LIVE_TAIL_MESSAGES: ChatMessage[] = [
    { role: 'user', content: '۔' },
    { role: 'user', content: '۔' },
    { role: 'user', content: '۔' },
  ];

  const GOOD_DESCRIPTION =
    '🔥 𝐓𝐢𝐤𝐓𝐨𝐤 1000 𝐋𝐢𝐤𝐞𝐬 — 𝐃𝐄𝐋𝐈𝐕𝐄𝐑𝐄𝐃 ✅\n' +
    '━━ ✦ ━━━━━━━━\n' +
    '• Service: *TikTok Likes*\n' +
    '• Quantity: 1000\n' +
    '• Price: *Rs 150*\n' +
    '📱 Order on WhatsApp: +92 305 6611551';

  beforeEach(() => {
    vi.clearAllMocks();
    // Stand-in for the real model that follows the system
    // prompt's rule exactly: it can only describe a deal the
    // turns actually state; otherwise it emits DEAL UNCLEAR.
    // The real model is exercised only live — this pins the
    // INPUTS, which are what the code controls.
    g.generateReply.mockImplementation(
      async (args: { messages: ChatMessage[] }) => {
        const joined = args.messages.map((m) => m.content).join('\n');
        const hasDeal =
          /1000.*(Likes|لائکس)/.test(joined) && /Rs 150/.test(joined);
        return {
          text: hasDeal
            ? GOOD_DESCRIPTION
            : 'DEAL UNCLEAR — the conversation does not state what was ordered.',
          usage: null,
        };
      },
    );
  });

  it('windowed real turns + inconsistent linked order + Rs 150 receipt yield TikTok 1000 Likes at Rs 150', async () => {
    const { description } = await generateDealDescription({
      config,
      messages: WINDOWED_MESSAGES,
      businessPhone: '+92 305 6611551',
      priceListSection: 'TikTok 1000 Likes — Rs 150',
      receipt: {
        amountRs: 150,
        sentAt: '2026-12-08T12:53:11.000Z',
        orderInconsistent: true,
        inconsistencyReason:
          'The payment screenshot shows Rs 150 but Cheapest TikTok 1000 View × 1 is Rs 50 at the verified price.',
      },
    });

    // Title is in the fancy Bold alphabet per the style pack;
    // the body carries the plain service name.
    expect(description).toContain('𝐓𝐢𝐤𝐓𝐨𝐤 1000 𝐋𝐢𝐤𝐞𝐬');
    expect(description).toContain('*TikTok Likes*');
    expect(description).toContain('Rs 150');
    expect(description).not.toContain('DEAL UNCLEAR');
    expect(description).not.toContain('TikTok Views');
    expect(description).not.toContain('Rs 500');
    expect(validateDealDescription(description, [50, 150, 500], 150)).toEqual(
      { valid: true, problems: [] },
    );
    // The model was warned off the inconsistent order, never
    // handed it as authoritative.
    const systemPrompt = g.generateReply.mock.calls[0][0]
      .systemPrompt as string;
    expect(systemPrompt).toContain('RECEIPT CONTEXT');
    expect(systemPrompt).toContain('flagged for review');
    expect(systemPrompt).not.toContain('Linked order:');
  });

  it('the live tail inputs yield DEAL UNCLEAR — the failure was the inputs, not the model', async () => {
    const { description } = await generateDealDescription({
      config,
      messages: LIVE_TAIL_MESSAGES,
      businessPhone: '+92 305 6611551',
      priceListSection: 'TikTok 1000 Likes — Rs 150',
      receipt: {
        amountRs: 150,
        sentAt: '2026-12-08T12:53:11.000Z',
        orderInconsistent: true,
        inconsistencyReason:
          'The payment screenshot shows Rs 150 but Cheapest TikTok 1000 View × 1 is Rs 50 at the verified price.',
      },
    });

    // Even with perfect receipt grounding in the prompt, three
    // dots state no deal — DEAL UNCLEAR is the instructed
    // output. This is the exact live output saved twice to
    // deal_descriptions on 2026-12-09 07:54/07:55 UTC.
    expect(description).toContain('DEAL UNCLEAR');
    expect(validateDealDescription(description, [150], 150).valid).toBe(
      false,
    );
    expect(validateDealDescription(description, [150], 150).problems).toContain(
      'deal_unclear',
    );
  });
});
