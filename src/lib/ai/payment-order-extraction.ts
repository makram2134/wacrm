import type { AiConfig, AiUsage, ChatMessage } from './types';
import { generateReply } from './generate';
import {
  buildPriceListPromptSection,
  lookupStorePrice,
  type StorePriceEntry,
} from '../store-prices';
import { parseStatedQuantity } from '../orders/intent';

/**
 * Payment-order deal extraction (Part 3 — owner-confirmed order
 * creation).
 *
 * When the owner clicks "Send to AI to confirm this order" on a
 * payment screenshot, the AI reads the conversation and identifies
 * the deal the customer just paid for (service, quantity, unit
 * price). Nothing here is trusted on its own: the extracted deal is
 * always re-validated against the verified store price list in
 * `../orders/create-from-payment.ts` (`resolvePaymentDeal`), and a
 * deal that cannot be verified becomes a needs-review order —
 * never a guessed order.
 *
 * Two extractors:
 * - AI (`extractPaymentOrderWithAi`): Gemini reads the full chat
 *   and returns strict JSON. Falls back to the deterministic
 *   extractor when the model is unavailable or its answer is
 *   unclear/unparsable.
 * - Deterministic (`extractPaymentOrderDeterministic`): pure text
 *   matching — `lookupStorePrice` over the chat text plus the
 *   stated-quantity parser. No model call, no invention.
 */

export interface ExtractedPaymentOrder {
  /** Service name as the chat states it (validated downstream). */
  serviceName: string;
  /** Quantity, 1..999. */
  quantity: number;
  /** Unit price in Rs when the chat states (or uniquely implies)
   *  one; null when it does not. The validator resolves a null
   *  price from the verified list (single tier, or the tier the
   *  screenshot amount matches). */
  unitPriceRs: number | null;
  /** Which extractor produced this deal. */
  source: 'ai' | 'chat';
}

export const PAYMENT_ORDER_EXTRACTION_SYSTEM_PROMPT =
  'You read a WhatsApp conversation between a digital-services store owner (AH Vision) and a customer who has just sent a payment screenshot. ' +
  'Identify the deal the customer just paid for: the service, the quantity, and the unit price in Rs. ' +
  'Reply with ONLY a JSON object, no preamble, no explanation, no markdown fences:\n' +
  '{"service_name": "<exact service name from the verified price list below>", "quantity": <number, 1 when not stated>, "unit_price_rs": <number or null>}.\n' +
  'Rules: base everything ONLY on the conversation and the verified price list below. Never invent a service, a quantity, or a price. ' +
  'Use the service name exactly as it appears in the price list. Quantity is 1 unless the chat states a quantity. ' +
  'Set unit_price_rs only when the chat states a price or the screenshot amount below matches exactly one verified tier for the service; otherwise null. ' +
  'If the conversation does not identify what was ordered, reply with exactly this JSON and nothing else: {"unclear": true, "reason": "<one short sentence>"}.\n' +
  'If the screenshot amount does not match the deal price, still report the deal as identified — do not change the service or price to force a match; the mismatch is flagged separately.';

/**
 * Build the system prompt for one extraction. Pure (exported for
 * tests): the verified price list and the screenshot amount are
 * inlined so the model has exactly one source for each.
 */
export function buildPaymentOrderExtractionPrompt(args: {
  priceListSection?: string;
  amountRs?: number | null;
}): string {
  let prompt = PAYMENT_ORDER_EXTRACTION_SYSTEM_PROMPT;
  if (args.amountRs != null) {
    prompt += `\n\nThe payment screenshot shows Rs ${args.amountRs}.`;
  } else {
    prompt +=
      '\n\nNo amount could be read from the payment screenshot — do not guess one.';
  }
  if (args.priceListSection?.trim()) {
    prompt += `\n\n${args.priceListSection.trim()}`;
  }
  return prompt;
}

/** A parsed extraction: a deal, or an explicit "unclear". */
export type ParsedPaymentOrderExtraction =
  | { ok: true; deal: Omit<ExtractedPaymentOrder, 'source'> }
  | { ok: false; reason: string };

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  return fenced ? fenced[1].trim() : trimmed;
}

/**
 * Parse the model's JSON answer. Strict — anything malformed,
 * missing, or out of range is "unclear", never a guessed deal.
 * Pure (exported for tests).
 */
export function parsePaymentOrderExtraction(
  text: string,
): ParsedPaymentOrderExtraction {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripCodeFence(text));
  } catch {
    return { ok: false, reason: 'model answer was not valid JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'model answer was not a JSON object' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.unclear === true) {
    const reason =
      typeof obj.reason === 'string' && obj.reason.trim()
        ? obj.reason.trim()
        : 'the model could not identify the deal';
    return { ok: false, reason };
  }
  if (typeof obj.service_name !== 'string' || !obj.service_name.trim()) {
    return { ok: false, reason: 'model answer has no service_name' };
  }
  const quantity =
    obj.quantity === undefined || obj.quantity === null
      ? 1
      : obj.quantity;
  if (
    typeof quantity !== 'number' ||
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > 999
  ) {
    return { ok: false, reason: 'model answer has an invalid quantity' };
  }
  const unitPrice =
    obj.unit_price_rs === undefined || obj.unit_price_rs === null
      ? null
      : obj.unit_price_rs;
  if (
    unitPrice !== null &&
    (typeof unitPrice !== 'number' ||
      !Number.isFinite(unitPrice) ||
      unitPrice <= 0)
  ) {
    return { ok: false, reason: 'model answer has an invalid unit_price_rs' };
  }
  return {
    ok: true,
    deal: {
      serviceName: obj.service_name.trim(),
      quantity,
      unitPriceRs: unitPrice,
    },
  };
}

export interface ExtractPaymentOrderWithAiArgs {
  config: AiConfig;
  /** Recent conversation turns, oldest first (see buildConversationContext). */
  messages: ChatMessage[];
  /** Verified store price entries (never invented). */
  priceEntries: StorePriceEntry[];
  /** Amount read from the payment screenshot by vision, or null. */
  amountRs?: number | null;
}

export interface ExtractPaymentOrderWithAiResult {
  /** The extracted deal, or null when the model could not identify one. */
  deal: ExtractedPaymentOrder | null;
  /** Why the model could not identify a deal (null when it did). */
  unclearReason: string | null;
  /** Provider token usage for the call, or null when unreported. */
  usage: AiUsage | null;
}

/**
 * Ask the model to identify the deal. Returns null (with a reason)
 * when the model says unclear or its answer does not parse — the
 * caller falls back to the deterministic extractor. Throws AiError
 * on provider failure, like generateDealDescription does.
 */
export async function extractPaymentOrderWithAi({
  config,
  messages,
  priceEntries,
  amountRs,
}: ExtractPaymentOrderWithAiArgs): Promise<ExtractPaymentOrderWithAiResult> {
  const systemPrompt = buildPaymentOrderExtractionPrompt({
    priceListSection: buildPriceListPromptSection(priceEntries),
    amountRs: amountRs ?? null,
  });
  const { text, usage } = await generateReply({
    config,
    systemPrompt,
    messages,
  });
  const parsed = parsePaymentOrderExtraction(text);
  if (!parsed.ok) {
    return { deal: null, unclearReason: parsed.reason, usage };
  }
  return {
    deal: { ...parsed.deal, source: 'ai' },
    unclearReason: null,
    usage,
  };
}

/**
 * Deterministic fallback: match the chat text against the verified
 * store list (`lookupStorePrice`) and pull a stated quantity
 * (`parseStatedQuantity`). Pure — no model call, no invention.
 * Returns null when the chat names no verified service.
 *
 * The unit price is resolved only when it is unambiguous: a single
 * verified tier, or the one tier whose price × quantity equals the
 * screenshot amount. Otherwise null, and the validator flags the
 * order for review instead of guessing a tier.
 */
export function extractPaymentOrderDeterministic(args: {
  messages: ChatMessage[];
  priceEntries: StorePriceEntry[];
  amountRs?: number | null;
}): ExtractedPaymentOrder | null {
  const text = args.messages
    .map((m) => m.content)
    .join('\n')
    .trim();
  if (!text) return null;
  const entry = lookupStorePrice(args.priceEntries, text);
  if (!entry) return null;
  const quantity = parseStatedQuantity(text);
  let unitPriceRs: number | null = null;
  if (entry.prices.length === 1) {
    unitPriceRs = entry.prices[0];
  } else if (args.amountRs != null) {
    const candidates = entry.prices.filter(
      (p) => Math.abs(p * quantity - args.amountRs!) <= 1,
    );
    if (candidates.length === 1) unitPriceRs = candidates[0];
  }
  return {
    serviceName: entry.name,
    quantity,
    unitPriceRs,
    source: 'chat',
  };
}
