/**
 * Buying-intent detection (Phase 1 — AI Sales Engine).
 *
 * Pure function: decides whether the customer's latest message is a
 * buying signal, and — when the words match a real store service —
 * which service. Roman Urdu / Hinglish + English.
 *
 * Confidence:
 *   - 'high' — the message BOTH matches a real store service
 *     (`lookupStorePrice`) AND carries order intent (order/buy/book/
 *     payment phrasings, "mujhe … chahiye", "lena hai", …).
 *   - 'low'  — order intent without a confident service match, or a
 *     matched service with only weak intent (a bare "chahiye").
 *   - no intent — pure price questions ("kitne ka hai?"), greetings,
 *     complaints, status checks. Those are NOT buying signals.
 */
import { lookupStorePrice, type StorePriceEntry } from '@/lib/store-prices'

export interface BuyingIntentResult {
  intent: boolean
  serviceName: string | null
  confidence: 'high' | 'low'
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Strong order-intent phrasings (matched on normalized text). */
const STRONG_PHRASES = [
  'bhej do',
  'confirm karo',
  'order confirm',
  'order karna hai',
  'order karna',
  'order kar do',
  'order dena',
  'place order',
  'i want to order',
  'want to buy',
  'want to purchase',
  'book karo',
  'book kar do',
  'book karna',
  'payment kar dunga',
  'payment kar dungi',
  'payment kar doon',
  'payment kar doonga',
  'payment bhej dunga',
  'payment bhej dungi',
  'payment send kar dunga',
  'pay kar dunga',
  'pay kar dungi',
  'lena hai',
  'le loon',
  'le loonga',
  'mujhe chahiye',
] as const

/** Single strong intent words (word-boundary matched). */
const STRONG_WORDS = new Set(['buy', 'purchase', 'purchasing', 'book'])

export function detectBuyingIntent(
  text: string,
  entries: StorePriceEntry[],
): BuyingIntentResult {
  const noIntent: BuyingIntentResult = {
    intent: false,
    serviceName: null,
    confidence: 'low',
  }
  const normalized = normalize(text)
  if (!normalized) return noIntent

  // Complaints / status checks are not buying signals, even when
  // they name a service ("mere TikTok likes order ka status?").
  if (
    /\b(status|refund|cancel|complaint|shikayat|nahi aaye|nahi aaya|nahi mile|nahi mila|galat|wrong|fake)\b/.test(
      normalized,
    )
  ) {
    return noIntent
  }

  const service = lookupStorePrice(entries, text)
  const serviceName = service ? service.name : null

  const padded = ` ${normalized} `
  const strongPhrase = STRONG_PHRASES.some((phrase) =>
    padded.includes(` ${phrase} `),
  )
  const tokens = new Set(normalized.split(' '))
  const strongWord = [...tokens].some((t) => STRONG_WORDS.has(t))
  // "mujhe … chahiye" with the service in between ("mujhe TikTok
  // likes chahiye") is a real order; a bare "chahiye" is only weak.
  const mujheChahiye = /\bmujhe\b.*\bchahiye\b/.test(normalized)
  const weakChahiye = !mujheChahiye && /\bchahiye\b/.test(normalized)
  // A bare "order" counts as intent only together with a service
  // ("TikTok likes order karna hai" is covered by the phrases; plain
  // "order" + service is the remaining case).
  const orderWord = service !== null && tokens.has('order')

  const strong = strongPhrase || strongWord || mujheChahiye || orderWord

  if (strong && service) {
    return { intent: true, serviceName, confidence: 'high' }
  }
  if (strong) {
    return { intent: true, serviceName: null, confidence: 'low' }
  }
  if (service && weakChahiye) {
    return { intent: true, serviceName, confidence: 'low' }
  }
  return noIntent
}
