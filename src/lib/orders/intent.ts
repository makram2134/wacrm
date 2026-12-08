/**
 * Order-confirm intent detection for the webhook (feature 2).
 *
 * The Order Confirm flow already triggers on the customer keywords
 * "bhej do", "confirm karo" and "order confirm". This module is the
 * code mirror of that intent: it recognises the same phrases in an
 * inbound text message, and pulls a stated quantity out of the
 * message when the customer gave one ("2 pcs", "quantity 3",
 * "x2"). Pure logic — no I/O — so it is unit-tested in isolation.
 */

/** The order-confirm phrases, matching the Order Confirm flow. */
export const ORDER_CONFIRM_PHRASES = [
  'bhej do',
  'confirm karo',
  'order confirm',
] as const

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function matchesOrderConfirmIntent(text: string): boolean {
  const normalized = ` ${normalize(text)} `
  return ORDER_CONFIRM_PHRASES.some((phrase) =>
    normalized.includes(` ${phrase} `),
  )
}

/**
 * Quantity stated in the message, e.g. "2 pcs", "3 quantity",
 * "x2", "2 items". Returns 1 when nothing is stated, and clamps
 * to 1..999. Only explicit quantity phrasings count — a bare
 * number ("1000 likes") must NOT become a quantity.
 */
export function parseStatedQuantity(text: string): number {
  const lower = text.toLowerCase()
  const patterns = [
    /(\d{1,3})\s*(?:pcs|pieces|items?|quantity|qty|packs?|sets?)\b/,
    /\bquantity\s*(?:is|:|=)?\s*(\d{1,3})\b/,
    /\bqty\s*(?:is|:|=)?\s*(\d{1,3})\b/,
    /\bx\s*(\d{1,3})\b/,
  ]
  for (const pattern of patterns) {
    const match = lower.match(pattern)
    if (match) {
      const n = Number.parseInt(match[1], 10)
      if (Number.isFinite(n) && n >= 1) return Math.min(n, 999)
    }
  }
  return 1
}

// --- Sales-order details (Phase 1 — AI Sales Engine) --------------

/**
 * Discount percent the customer and the agent agreed in the
 * conversation, e.g. "10% discount", "10 percent off", "discount
 * 15%". Returns null when no discount is stated. Clamped to 0..100.
 * This only PARSES — whether the percent is within the owner's
 * negotiation floor is validated server-side in the orders route,
 * never here.
 */
export function parseNegotiatedDiscountPct(text: string): number | null {
  const patterns = [
    /(\d{1,3})\s*(?:%|percent)\s*(?:off|discount|less|kam)\b/i,
    /\bdiscount\s*(?:of\s*)?(\d{1,3})\s*(?:%|percent)/i,
    /\boff\s*(?:of\s*)?(\d{1,3})\s*(?:%|percent)/i,
  ]
  for (const pattern of patterns) {
    const match = text.match(pattern)
    if (match) {
      const n = Number.parseInt(match[1], 10)
      if (Number.isFinite(n)) return Math.max(0, Math.min(100, n))
    }
  }
  return null
}

/**
 * Find a code token adjacent to a keyword in the text. The token must
 * sit right after the keyword ("promo code AH10", "my code is
 * SAVE20", "code: WELCOME10") or right before it ("AH10 promo
 * code"). A token further away — e.g. "TIKTOK" in "code nahi hai,
 * TIKTOK likes chahiye" — is NOT a code. The token itself must be
 * uppercase in the original text; a lowercase word is not a code.
 * Returns null when nothing fits.
 */
function extractCodeNearKeyword(text: string, keyword: RegExp): string | null {
  const kw = keyword.exec(text)
  if (!kw) return null
  const after = text.slice(kw.index + kw[0].length)
  const afterMatch =
    /^\s*(?:code\s+)?(?:is\s+|:\s*|=\s*|-+\s*)?([A-Z0-9]{4,20})\b/.exec(after)
  if (afterMatch) return afterMatch[1]
  const before = text.slice(Math.max(0, kw.index - 32), kw.index)
  const beforeMatch = /([A-Z0-9]{4,20})\s*$/.exec(before)
  if (beforeMatch) return beforeMatch[1]
  return null
}

/**
 * Promo code stated in the conversation, e.g. "promo code AH10",
 * "use coupon SAVE20", "my discount code is WELCOME10". Returns null
 * when no code token sits near a promo/coupon/code word.
 */
export function parsePromoCode(text: string): string | null {
  return extractCodeNearKeyword(
    text,
    /\b(?:promo(?:tion(?:al)?)?\s*code|discount\s*code|coupon(?:\s*code)?|code)\b/i,
  )
}

/**
 * Referral code stated in the conversation, e.g. "referral code
 * REF123", "my refer code is ALI50". Returns null when no code token
 * sits near a referral/refer word. "Refer a friend" (no token) is
 * not a code.
 */
export function parseReferralCode(text: string): string | null {
  return extractCodeNearKeyword(text, /\breferral(?:\s*code)?|\brefer\b/i)
}

export interface SalesOrderDetails {
  /** Agreed discount percent (0..100), or null when none was stated. */
  negotiatedPct: number | null
  /** Promo code token, or null. */
  promoCode: string | null
  /** Referral code token, or null. */
  referralCode: string | null
}

/** All three sales-order details parsed from one text in one pass. */
export function parseSalesOrderDetails(text: string): SalesOrderDetails {
  return {
    negotiatedPct: parseNegotiatedDiscountPct(text),
    promoCode: parsePromoCode(text),
    referralCode: parseReferralCode(text),
  }
}
