/**
 * Detect which language a customer wrote in, so the AI can reply in
 * the same language (Feature 6). Text messages only — voice notes are
 * always answered in English per the owner's standing order, and the
 * caller must not run detection on a voice-note transcript.
 *
 * Three outcomes:
 *   - 'urdu'     — Urdu script (Arabic-script characters).
 *   - 'hinglish' — Roman Urdu / Hinglish: Latin script with Roman-Urdu
 *                  words (mujhe, chahiye, kya, kitne, ...).
 *   - 'english'  — anything else (default; English is the safe reply
 *                  language when the text gives no Roman-Urdu signal).
 */

export type CustomerLanguage = 'urdu' | 'hinglish' | 'english'

/** Urdu/Arabic-script ranges (incl. presentation forms). */
const URDU_SCRIPT_RE = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/

/**
 * Words that only (or overwhelmingly) occur in Roman Urdu / Hinglish,
 * not in English. Deliberately excludes ambiguous words such as
 * "main", "mein" is kept (not an English word), "aur" is excluded
 * (rare English/French word) — other keywords catch those sentences.
 */
const ROMAN_URDU_WORDS = new Set([
  'kya', 'kyu', 'kyun', 'kaise', 'kese', 'kaisa', 'kaisi',
  'mujhe', 'mujhse', 'mera', 'meri', 'mere', 'apka', 'aapka', 'apki', 'aapki',
  'chahiye', 'chahiyeh', 'batao', 'batayein', 'bataye', 'bataein',
  'kitne', 'kitna', 'kitni', 'kab', 'kahan', 'kidhar',
  'nahi', 'nahin', 'nai', 'acha', 'theek', 'zaroor', 'shukriya',
  'salam', 'assalam', 'bhai', 'baji', 'hai', 'hain', 'hoon', 'hun',
  'kro', 'krna', 'krdo', 'lena', 'dena', 'karna', 'kr', 'krne',
  'liye', 'mein', 'wala', 'wali', 'walay', 'raha', 'rahi', 'rahe',
  'paisa', 'paisay', 'rupees', 'rupay', 'krni', 'hogaya', 'hogya',
])

/**
 * Detect the customer's language from their message text. Pure and
 * cheap — no model call, no network. Urdu script wins over keywords
 * (a mixed message is answered in Urdu); a single Roman-Urdu word is
 * enough signal for Hinglish, since these words do not occur in
 * English sentences.
 */
export function detectCustomerLanguage(text: string): CustomerLanguage {
  if (!text || !text.trim()) return 'english'
  if (URDU_SCRIPT_RE.test(text)) return 'urdu'
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
  if (words.some((w) => ROMAN_URDU_WORDS.has(w))) return 'hinglish'
  return 'english'
}

/**
 * The system-prompt line for the detected language. Returns null for
 * English (the scaffold already says "reply in the same language the
 * customer is writing in"). The caller passes this into
 * `buildSystemPrompt` as `replyLanguage`; `replyInEnglish` (voice
 * notes) always wins over it.
 */
export function languageInstruction(language: CustomerLanguage): string | null {
  switch (language) {
    case 'hinglish':
      return (
        'The customer wrote in Roman Urdu / Hinglish (Latin script). Reply in the same language — ' +
        'Roman Urdu / Hinglish, written in Latin script just like the customer writes. ' +
        'Do not switch to English, and do not reply in Urdu script.'
      )
    case 'urdu':
      return (
        'The customer wrote in Urdu (Urdu script). Reply in Urdu, in Urdu script, ' +
        'just like the customer writes. Do not switch to English or Roman Urdu.'
      )
    case 'english':
      return null
  }
}
