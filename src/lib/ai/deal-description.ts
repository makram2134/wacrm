import type { AiConfig, AiUsage, ChatMessage } from './types';
import { generateReply } from './generate';
import { buildStylePackPromptSection } from './deal-description-style';

/**
 * Payment-screenshot deal-description generator (AI automation batch,
 * Feature 1).
 *
 * After a customer pays, the owner wants a ready-to-paste promo for the
 * WhatsApp groups: a stylish title, the complete deal details, good
 * formatting with relevant emojis, and the BUSINESS WhatsApp number at
 * the bottom — so group members order from the store, and the
 * customer's own number never appears in a public post (it is also
 * blurred out of the screenshot by the privacy-blur step). The model
 * reads the FULL conversation (not just the payment message) to
 * identify the deal that was just finalized.
 *
 * Styling: the title is written in a fancy Unicode alphabet from the
 * style pack (exact character sets of fancy-fonts.com's stylish text
 * generator, see deal-description-style.ts) — the model copies the
 * characters from the pack, never invents look-alikes. Dividers and
 * emojis come from the symbols pack. Prices and service names use
 * WhatsApp formatting (*bold*, _italic_) and stay plain digits.
 *
 * Grounding rules, same as the summary route: prices come ONLY from
 * the conversation or the verified store price list handed in — the
 * model must never invent a service, a quantity, or a price. When the
 * deal can't be identified from the conversation, the model says so
 * instead of guessing.
 */

export const DEAL_DESCRIPTION_SYSTEM_PROMPT =
  'You write a promotional deal description for a WhatsApp group post, for the owner of a digital-services store (AH Vision). ' +
  'Read the whole conversation and identify the deal that was just finalized (service, quantity, price, and any delivery promise). ' +
  'Write the description in Roman Urdu/Hinglish with relevant emojis, in this exact shape:\n' +
  'Line 1: the title in a FANCY alphabet from the style pack below (pick Bold, Bold Script, Sans Bold, or Double-Struck — copy its characters EXACTLY from the pack, never invent look-alike letters), plus 1-2 emojis (e.g. "🔥 𝐓𝐢𝐤𝐓𝐨𝐤 1000 𝐋𝐢𝐤𝐞𝐬 — 𝐃𝐄𝐋𝐈𝐕𝐄𝐑𝐄𝐃 ✅"). Use a fancy alphabet ONLY for this title line — never for the body, prices, or phone numbers.\n' +
  'Line 2: one divider from the symbols pack (e.g. "━━ ✦ ━━━━━━━━").\n' +
  'Then 3-6 short lines with the complete deal details: service, quantity, price in Rs, and delivery/start time when stated. ' +
  'Put the service name and the price in WhatsApp bold with *asterisks* (e.g. "*TikTok Likes*" and "*Rs 950*"), and use _underscores_ for italic emphasis where it helps. Start detail lines with a bullet from the symbols pack.\n' +
  'Last line: "📱 Order on WhatsApp: " followed by the business WhatsApp number given below — use ONLY that number; never invent or guess a number, and never put the customer\'s number here.\n' +
  'Rules: base everything ONLY on the conversation and the verified price list below. Never invent a service, a quantity, a price, or a delivery time. ' +
  'If the conversation does not state a price, write "Price: inbox for details" instead of a number. ' +
  'If you cannot identify what was ordered, reply with exactly: "DEAL UNCLEAR — the conversation does not state what was ordered." ' +
  'Output only the description — no preamble, no explanation, no extra lines.\n\n' +
  buildStylePackPromptSection();

export interface GenerateDealDescriptionArgs {
  config: AiConfig;
  /** Recent conversation turns, oldest first (see buildConversationContext). */
  messages: ChatMessage[];
  /**
   * The store's business WhatsApp number (digits, as resolved from
   * whatsapp_config via Meta) — shown on the last line so group
   * members order from the store. Null when WhatsApp is not
   * connected or Meta cannot tell us the number.
   */
  businessPhone: string | null;
  /** Verified store price list section, or '' when unavailable. */
  priceListSection?: string;
  /**
   * The order linked to the payment receipt this description is
   * for — passed ONLY when the route verified it is consistent
   * with the receipt (not flagged for review and its total equals
   * the receipt amount). Its service, quantity and price are
   * authoritative: the model describes THAT deal. Absent when
   * there is no receipt, no linked order, or the linked order is
   * inconsistent (see `receipt.orderInconsistent`).
   */
  linkedOrder?: LinkedOrderDeal | null;
  /**
   * Receipt context for the payment this description is for:
   * the amount read off the receipt, when the receipt was sent,
   * and whether the linked order was flagged inconsistent.
   * Absent when the request carries no receipt (no messageId).
   */
  receipt?: ReceiptContext | null;
}

/**
 * The deal on an order linked to a payment receipt. Every field is
 * optional-safe: the prompt builder only states the fields that
 * are actually present, and never invents a missing one.
 */
export interface LinkedOrderDeal {
  serviceName?: string | null;
  quantity?: number | null;
  unitPriceRs?: number | null;
  totalRs?: number | null;
}

/**
 * What the payment receipt itself tells us, independent of the
 * conversation turns (whose recent tail may be about a LATER deal
 * — e.g. the customer sending a new link for views the day after
 * paying for likes).
 */
export interface ReceiptContext {
  /** Amount in Rs read off the payment receipt, when known. */
  amountRs?: number | null;
  /** ISO timestamp of when the receipt message was sent. */
  sentAt?: string | null;
  /**
   * True when an order is linked to this receipt but must NOT be
   * trusted: flagged for review, or its total does not match the
   * receipt amount. The model is warned off its service/price.
   */
  orderInconsistent?: boolean;
  /** Human-readable reason the linked order is inconsistent. */
  inconsistencyReason?: string | null;
}

export interface DealDescriptionResult {
  /** The generated description, ready to copy-paste. */
  description: string;
  /** Provider token usage for the call, or null when unreported. */
  usage: AiUsage | null;
}

/**
 * Format a receipt ISO timestamp as a stable UTC date/time for the
 * prompt ("2026-12-08 12:53 UTC"). Falls back to the raw string
 * when it does not parse — the anchor is still shown, never
 * dropped or re-invented.
 */
function formatReceiptSentAt(sentAt: string): string {
  const d = new Date(sentAt);
  if (Number.isNaN(d.getTime())) return sentAt;
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`
  );
}

/**
 * The "receipt context" section appended to the system prompt.
 * Pure (exported for tests). Only the grounding the route actually
 * verified is stated: an authoritative linked order, the receipt
 * amount, the receipt time, and — when the linked order is
 * inconsistent — a warning that names the reason and forbids
 * using that order's service/price. When the linked order is
 * inconsistent its details are never stated as authoritative.
 */
export function buildReceiptContextSection(args: {
  linkedOrder?: LinkedOrderDeal | null;
  receipt?: ReceiptContext | null;
}): string {
  const { linkedOrder, receipt } = args;
  const inconsistent = receipt?.orderInconsistent === true;
  const lines: string[] = [];
  const serviceName =
    typeof linkedOrder?.serviceName === 'string'
      ? linkedOrder.serviceName.trim()
      : '';
  if (serviceName && !inconsistent) {
    const details = [`service "${serviceName}"`];
    if (typeof linkedOrder?.quantity === 'number')
      details.push(`quantity ${linkedOrder.quantity}`);
    if (typeof linkedOrder?.unitPriceRs === 'number')
      details.push(`unit price Rs ${linkedOrder.unitPriceRs}`);
    if (typeof linkedOrder?.totalRs === 'number')
      details.push(`total Rs ${linkedOrder.totalRs}`);
    lines.push(
      'Describe THAT deal — service, quantity and price below are authoritative; do not substitute another service or price.',
      `Linked order: ${details.join(', ')}.`,
    );
  }
  if (typeof receipt?.amountRs === 'number') {
    lines.push(
      `The payment receipt for this description shows Rs ${receipt.amountRs} — the description's price MUST be Rs ${receipt.amountRs}.`,
    );
  }
  if (receipt?.sentAt) {
    lines.push(
      `Describe the deal that was finalized around when this payment was sent (${formatReceiptSentAt(receipt.sentAt)}), not deals discussed later in the conversation.`,
    );
  }
  if (inconsistent) {
    const reason = receipt?.inconsistencyReason?.trim();
    lines.push(
      reason
        ? `The order linked to this receipt is flagged for review (${reason}) — do NOT use its service or price; describe the deal this receipt paid for from the conversation and the receipt amount.`
        : 'The order linked to this receipt is flagged for review — do NOT use its service or price; describe the deal this receipt paid for from the conversation and the receipt amount.',
    );
  }
  if (lines.length === 0) return '';
  return `RECEIPT CONTEXT — grounding for this description:\n${lines.join('\n')}`;
}

/**
 * Build the system prompt for a deal description. Pure (exported for
 * tests): the business number and price list are inlined so the model
 * has exactly one source for each.
 */
export function buildDealDescriptionSystemPrompt(args: {
  businessPhone: string | null;
  priceListSection?: string;
  linkedOrder?: LinkedOrderDeal | null;
  receipt?: ReceiptContext | null;
}): string {
  const { businessPhone, priceListSection, linkedOrder, receipt } = args;
  let prompt = DEAL_DESCRIPTION_SYSTEM_PROMPT;
  if (businessPhone) {
    prompt += `\n\nBusiness WhatsApp number (use this exact number on the last line, after "📱 Order on WhatsApp: "): ${businessPhone}`;
  } else {
    prompt +=
      '\n\nNo business number is on file — put "📱 Order: inbox to order" as the last line instead of a number.';
  }
  if (priceListSection?.trim()) {
    prompt += `\n\n${priceListSection.trim()}`;
  }
  const receiptSection = buildReceiptContextSection({ linkedOrder, receipt });
  if (receiptSection) {
    prompt += `\n\n${receiptSection}`;
  }
  return prompt;
}

/** Generate the deal description. Throws AiError on provider failure. */
export async function generateDealDescription({
  config,
  messages,
  businessPhone,
  priceListSection,
  linkedOrder,
  receipt,
}: GenerateDealDescriptionArgs): Promise<DealDescriptionResult> {
  const systemPrompt = buildDealDescriptionSystemPrompt({
    businessPhone,
    priceListSection,
    linkedOrder,
    receipt,
  });
  const { text, usage } = await generateReply({
    config,
    systemPrompt,
    messages,
  });
  return { description: text.trim(), usage };
}

/**
 * Validate a generated description before it is shown as
 * copy-ready. Pure — the route and the UI share it.
 *
 * - Must be non-empty and must not be the DEAL UNCLEAR sentinel.
 * - Every "Rs <amount>" price in it must appear in the verified
 *   price list (when one is supplied) — a price the store never
 *   quoted is an invented price.
 * - When `expectedAmountRs` is given (the amount read off the
 *   payment receipt), every "Rs <amount>" in it must equal that
 *   amount — a description priced differently from the receipt
 *   is the wrong deal, even when its price is a verified tier
 *   (e.g. Rs 500 for a 10,000-views tier on a Rs 150 receipt).
 *   Each mismatch adds `price_mismatch_proof:<amount>`.
 * - The last line must carry a contact line: the business WhatsApp
 *   number (local or +92 form) or the "inbox to order" fallback —
 *   a description without a contact line is not postable.
 */
export function validateDealDescription(
  description: string,
  allowedPrices: number[],
  expectedAmountRs?: number | null,
): { valid: boolean; problems: string[] } {
  const problems: string[] = [];
  const text = description.trim();
  if (!text) {
    problems.push('empty');
    return { valid: false, problems };
  }
  if (text.startsWith('DEAL UNCLEAR')) {
    problems.push('deal_unclear');
    return { valid: false, problems };
  }
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  const lastLine = lines[lines.length - 1] ?? '';
  if (!/(\+?\d[\d\s-]{9,}|inbox to order)/i.test(lastLine)) {
    problems.push('missing_contact_line');
  }
  if (allowedPrices.length > 0) {
    const allowed = new Set(allowedPrices);
    const priceMatches = text.matchAll(/Rs\s*([\d,]+)/g);
    for (const m of priceMatches) {
      const amount = Number(m[1].replace(/,/g, ''));
      if (!allowed.has(amount)) problems.push(`unverified_price:${amount}`);
    }
  }
  if (typeof expectedAmountRs === 'number') {
    const priceMatches = text.matchAll(/Rs\s*([\d,]+)/g);
    for (const m of priceMatches) {
      const amount = Number(m[1].replace(/,/g, ''));
      if (amount !== expectedAmountRs)
        problems.push(`price_mismatch_proof:${amount}`);
    }
  }
  return { valid: problems.length === 0, problems };
}
