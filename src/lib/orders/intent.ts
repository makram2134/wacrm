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
