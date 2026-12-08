import type { AiConfig, AiUsage, ChatMessage } from './types';
import { generateReply } from './generate';

/**
 * Payment-screenshot deal-description generator (AI automation batch,
 * Feature 1).
 *
 * After a customer pays, the owner wants a ready-to-paste promo for the
 * WhatsApp groups: an attractive title, the complete deal details, good
 * formatting with relevant emojis, and the customer's WhatsApp number at
 * the bottom — so nothing has to be written by hand. The model reads
 * the FULL conversation (not just the payment message) to identify the
 * deal that was just finalized.
 *
 * Grounding rules, same as the summary route: prices come ONLY from the
 * conversation or the verified store price list handed in — the model
 * must never invent a service, a quantity, or a price. When the deal
 * can't be identified from the conversation, the model says so instead
 * of guessing.
 */

export const DEAL_DESCRIPTION_SYSTEM_PROMPT =
  'You write a promotional deal description for a WhatsApp group post, for the owner of a digital-services store (AH Vision). ' +
  'Read the whole conversation and identify the deal that was just finalized (service, quantity, price, and any delivery promise). ' +
  'Write the description in Roman Urdu/Hinglish with relevant emojis, in this exact shape:\n' +
  'Line 1: an attractive title with emojis (e.g. "🔥 TikTok 1000 Likes — DELIVERED ✅").\n' +
  'Then 3-6 short lines with the complete deal details: service, quantity, price in Rs, and delivery/start time when stated.\n' +
  'Last line: "📱 Order: " followed by the customer WhatsApp number given below — use ONLY that number; never invent or guess a number.\n' +
  'Rules: base everything ONLY on the conversation and the verified price list below. Never invent a service, a quantity, a price, or a delivery time. ' +
  'If the conversation does not state a price, write "Price: inbox for details" instead of a number. ' +
  'If you cannot identify what was ordered, reply with exactly: "DEAL UNCLEAR — the conversation does not state what was ordered." ' +
  'Output only the description — no preamble, no explanation, no extra lines.';

export interface GenerateDealDescriptionArgs {
  config: AiConfig;
  /** Recent conversation turns, oldest first (see buildConversationContext). */
  messages: ChatMessage[];
  /** The customer's WhatsApp number (digits), shown at the bottom. */
  contactPhone: string | null;
  /** Verified store price list section, or '' when unavailable. */
  priceListSection?: string;
}

export interface DealDescriptionResult {
  /** The generated description, ready to copy-paste. */
  description: string;
  /** Provider token usage for the call, or null when unreported. */
  usage: AiUsage | null;
}

/**
 * Build the system prompt for a deal description. Pure (exported for
 * tests): the customer number and price list are inlined so the model
 * has exactly one source for each.
 */
export function buildDealDescriptionSystemPrompt(args: {
  contactPhone: string | null;
  priceListSection?: string;
}): string {
  const { contactPhone, priceListSection } = args;
  let prompt = DEAL_DESCRIPTION_SYSTEM_PROMPT;
  if (contactPhone) {
    prompt += `\n\nCustomer WhatsApp number (use this exact number on the last line): ${contactPhone}`;
  } else {
    prompt +=
      '\n\nNo customer number is on file — put "📱 Order: inbox to order" as the last line instead of a number.';
  }
  if (priceListSection?.trim()) {
    prompt += `\n\n${priceListSection.trim()}`;
  }
  return prompt;
}

/** Generate the deal description. Throws AiError on provider failure. */
export async function generateDealDescription({
  config,
  messages,
  contactPhone,
  priceListSection,
}: GenerateDealDescriptionArgs): Promise<DealDescriptionResult> {
  const systemPrompt = buildDealDescriptionSystemPrompt({
    contactPhone,
    priceListSection,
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
 * - The last line must carry a phone number (or the "inbox to
 *   order" fallback) — a description without a contact line is not
 *   postable.
 */
export function validateDealDescription(
  description: string,
  allowedPrices: number[],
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
  return { valid: problems.length === 0, problems };
}
