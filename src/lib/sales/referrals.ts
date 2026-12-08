/**
 * Referral codes (AI Sales Engine, Phase 1) — pure functions.
 *
 * A contact's code is deterministic: 'AH-' + the first 6 hex
 * characters of their UUID (dashes stripped, uppercase). No
 * lookup table is needed to check a code — the orders and
 * referrals routes scan the account's contacts and compare.
 */

export const REFERRAL_CODE_PREFIX = 'AH-'

/** Deterministic referral code for a contact, e.g. 'AH-3F9A2C'. */
export function referralCodeForContact(contact: { id: string }): string {
  const hex = contact.id.replace(/-/g, '').toUpperCase()
  return `${REFERRAL_CODE_PREFIX}${hex.slice(0, 6)}`
}

/**
 * Extract a referral code token from a customer message
 * ("my code is AH-3F9A2C", "use AH-3f9a2c please"). Returns the
 * normalized uppercase code, or null when the text has none.
 */
export function parseReferralCode(text: string): string | null {
  if (typeof text !== 'string') return null
  const match = text.match(/\bAH-[0-9A-F]{6}\b/i)
  if (!match) return null
  return match[0].toUpperCase()
}
