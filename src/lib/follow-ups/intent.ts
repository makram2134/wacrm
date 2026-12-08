/**
 * Busy / payment-pending intent detection for smart follow-ups.
 *
 * When a customer says they are busy, will tell us later, will pay,
 * or will confirm in a bit, the smart follow-up sequence switches to
 * the slow cadence (first nudge after 6h, second after 24h) instead
 * of the aggressive silent-after-details cadence.
 *
 * HARD RULE — this detector NEVER classifies a payment confirmation
 * as intent. A message that says the payment is DONE ("payment kar
 * diya", "screenshot bhej diya", "paid") is a confirmation for the
 * payment-proof flow, not a promise to pay later. The exclusion
 * mirrors `PAYMENT_CONFIRMATION_RE` in
 * src/lib/marketing/inbound-menu.ts — the two must stay in sync, and
 * the tests pin the overlap cases ("payment kar diya" is a
 * confirmation, "payment karta hoon" is intent).
 *
 * Pure text test — no store lookup, no DB. Matched on a normalised
 * (lowercased, punctuation-stripped) copy, English + Roman Urdu /
 * Hinglish as the store's customers actually write them.
 */

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Past-tense payment confirmation — payment DONE, screenshot sent.
 * Mirrors PAYMENT_CONFIRMATION_RE (inbound-menu.ts): a payment word
 * (payment / paid / paisa / screenshot / amount) near a done-word
 * (kar diya / bhej diya / de diya / done / ho gaya / sent / paid).
 */
const PAYMENT_DONE_RE =
  /\b(payment|paid|paisa|paisay|screenshot|amount)\b[\s\S]{0,40}\b(kar di(ya|a)?|bhej di(ya|a)?|de di(ya|a)?|done|ho ?ga(y|ya|i)|sent|paid)\b/

/** Standalone done-phrases the windowed regex can miss. */
const PAYMENT_DONE_STANDALONE_RE =
  /\b(payment done|pay kar diya|paid kar diya|paid\b[\s\S]{0,30}\bscreenshot\b|screenshot (attached|sent))\b/

export function isPaymentConfirmation(text: string): boolean {
  const normalized = normalize(text)
  if (!normalized) return false
  return PAYMENT_DONE_RE.test(normalized) || PAYMENT_DONE_STANDALONE_RE.test(normalized)
}

/** "I'm busy" / "thoda busy hoon" — including deferrals ("batata hoon"). */
const BUSY_PATTERNS: RegExp[] = [
  /\bbusy\b/,
  /\bbatata hoon\b/,
  /\bbata (dunga|dungi|deta hoon|ta hoon|don ga)\b/,
  /\bbaad mein bata/,
  /\bkal bata/,
  /\bwill (let you know|tell you|inform you)\b/,
  /\blet you know\b/,
  /\bwill update you\b/,
]

/**
 * Payment-pending promises — future tense only. "payment karta
 * hoon" (I will pay / I pay) is intent; "payment kar diya" (I paid)
 * is a confirmation and is excluded above. Same for confirm-later:
 * "confirm karta hoon" promises a confirmation, it is not one.
 */
const PAYMENT_PENDING_PATTERNS: RegExp[] = [
  /\bpayment (karta hoon|kar raha hoon|kar dunga|kar dungi|bhej dunga|bhej raha hoon|kar deta hoon|de dunga)\b/,
  /\bpay (kar dunga|karta hoon|kar raha hoon|kar deta hoon)\b/,
  /\bpaisa (bhej dunga|de dunga|bhej raha hoon)\b/,
  /\bwill pay\b/,
  /\bconfirm (karta hoon|kar dunga|kar dungi|kar raha hoon|kar deta hoon)\b/,
  /\bder mein confirm\b/,
  /\bwill confirm\b/,
  /\bconfirm kar ke batata\b/,
]

export type BusyPaymentIntent = 'busy' | 'payment_pending'

/**
 * Classify one customer message. Returns null for anything else —
 * including every payment confirmation (see the hard rule above).
 * 'busy' covers being busy and deferring ("batata hoon");
 * 'payment_pending' covers pay-later and confirm-later promises.
 */
export function detectBusyPaymentIntent(text: string): BusyPaymentIntent | null {
  if (!text || !text.trim()) return null
  const normalized = normalize(text)
  if (!normalized) return null
  // A confirmation is never intent — check first, always.
  if (isPaymentConfirmation(text)) return null
  if (PAYMENT_PENDING_PATTERNS.some((p) => p.test(normalized))) return 'payment_pending'
  if (BUSY_PATTERNS.some((p) => p.test(normalized))) return 'busy'
  return null
}
