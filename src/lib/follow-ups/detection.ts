/**
 * Price-question detection for auto follow-ups.
 *
 * A message counts as a price question ONLY when BOTH hold:
 *   1. it confidently matches a real store service
 *      (`lookupStorePrice` in src/lib/store-prices.ts — at least 2
 *      shared tokens and >= 50% of the service name's tokens), and
 *   2. it contains price intent — words asking what something costs.
 *
 * Either half alone is not enough: "TikTok 1K Likes" with no price
 * words is a service mention, not a question; "kitne ka hai?" with
 * no service is unanswerable (and the bot must never invent a price
 * for an unknown service). Both halves together mean the customer
 * asked about the price of a real service and went quiet — exactly
 * the follow-up trigger.
 */
import {
  lookupStorePrice,
  type StorePriceEntry,
} from '@/lib/store-prices'

/**
 * Price-intent words/phrases, English + Roman Urdu/Hinglish as the
 * store's customers actually write them. Matched on a normalised
 * (lowercased, punctuation-stripped) copy of the text so "Price?"
 * and "PRICE kya hai" both hit. `rs` / `pkr` alone do NOT count —
 * they appear in statements too ("Rs 150 de dunga") — they only
 * count next to a question word (handled by the question-word list
 * below catching the same message, e.g. "Rs 150 kya hai?").
 */
export const PRICE_INTENT_PATTERNS: RegExp[] = [
  /\bprice\b/,
  /\bpricing\b/,
  /\brate\b/,
  /\brates\b/,
  /\bcost\b/,
  /\bcharges?\b/,
  /\bfee\b/,
  /\bfees\b/,
  /\bhow much\b/,
  /\bkitn[aeiou]\b/, // kitna / kitne / kitni / kitno
  /\bkya hai\b/,
  /\bkya h\b/,
  /\bkya rate\b/,
  /\bkitne ka\b/,
  /\bkitna ka\b/,
  /\bpaise\b/,
  /\bpaisa\b/,
  /\brs\b.*\?/, // "Rs ...?" — a question that mentions rupees
]

/** Words that turn a bare question mark into price intent. */
const PRICE_QUESTION_WORDS: RegExp[] = [
  /\bprice\b/,
  /\brate\b/,
  /\bcost\b/,
  /\bcharges?\b/,
  /\bkitn[aeiou]\b/,
  /\bkya\b/,
  /\bhow much\b/,
  /\brs\b/,
  /\bpkr\b/,
  /\bpaise\b/,
  /\bpaisa\b/,
]

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s?]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Does this text ask about a price? Pure text test — no store
 * lookup. A bare "?" or a bare "Rs 150" does NOT count; the message
 * must carry an explicit price word (or a price word + "?").
 */
export function hasPriceIntent(text: string): boolean {
  const normalized = normalize(text)
  if (!normalized) return false
  // Direct price words always count. A bare "?" never counts on its
  // own — it needs a price word next to it.
  for (const pattern of PRICE_INTENT_PATTERNS) {
    if (pattern.test(normalized)) return true
  }
  // "?" + a price-ish word also counts (covered above by the word
  // patterns themselves, so this branch only matters for words the
  // direct list missed — kept for symmetry, harmless if redundant).
  if (normalized.includes('?')) {
    return PRICE_QUESTION_WORDS.some((p) => p.test(normalized))
  }
  return false
}

export interface PriceQuestionResult {
  /** The matched store service, or null when this is not a price question. */
  entry: StorePriceEntry | null
}

/**
 * The full trigger test: real service + price intent. Returns the
 * matched entry so the caller can name the service in the reminder
 * ("You asked about the price of TikTok 1000 Likes ..."). Returns
 * `{ entry: null }` for anything else — never a guess.
 */
export function isPriceQuestion(
  text: string,
  entries: StorePriceEntry[],
): PriceQuestionResult {
  if (!text || !text.trim()) return { entry: null }
  if (!hasPriceIntent(text)) return { entry: null }
  const entry = lookupStorePrice(entries, text)
  return { entry }
}
