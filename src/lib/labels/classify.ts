/**
 * Customer label classification (Feature 6).
 *
 * Assigns the canonical labels (src/lib/labels.ts) from the FULL
 * conversation (every text message, both directions) plus order
 * facts. Two classifiers, same vocabulary — mirroring the
 * auto-tagging pattern (src/lib/team/auto-tagging.ts):
 *
 *   1. `assignLabels` — deterministic rules over the conversation
 *      and the orders table. Zero cost, zero latency, always
 *      available, fully unit-tested.
 *   2. `classifyLabelsWithAi` — optional AI pass over the same
 *      vocabulary via an injected text generator (the route wires
 *      `generateReply` from src/lib/ai/generate.ts). Any AI failure,
 *      empty reply, or unparseable output falls back to (1) — a
 *      label refresh must never fail because the model did.
 *
 * HARD RULE — classification NEVER consumes, reclassifies, or
 * delays a message. It reads history after the fact (manual /
 * scheduled refresh, or after a reply is sent). Payment
 * confirmations are NOT relabelled as intent: a "payment kar
 * diya" message keeps the payment-proof flow untouched; the
 * `payment_pending` label comes only from an unpaid order or a
 * future-tense promise (see src/lib/follow-ups/intent.ts).
 */
import {
  LABEL_KEYS,
  isLabelKey,
  type LabelKey,
} from '@/lib/labels'
import { detectBusyPaymentIntent } from '@/lib/follow-ups/intent'
import { lookupStorePrice, type StorePriceEntry } from '@/lib/store-prices'

export type ServiceCategory = 'TikTok' | 'YouTube' | 'Instagram' | 'Facebook'

const CATEGORY_BY_WORD: Record<string, ServiceCategory> = {
  tiktok: 'TikTok',
  youtube: 'YouTube',
  instagram: 'Instagram',
  facebook: 'Facebook',
  fb: 'Facebook',
}

const LABEL_BY_CATEGORY: Record<ServiceCategory, LabelKey> = {
  TikTok: 'tiktok_customer',
  YouTube: 'youtube_customer',
  Instagram: 'instagram_customer',
  Facebook: 'facebook_customer',
}

/** Explicit buying-interest words, English + Roman Urdu. */
const INTEREST_PATTERNS: RegExp[] = [
  /\binterested\b/,
  /\bchahiye\b/,
  /\border karna\b/,
  /\border karna hai\b/,
  /\bi want\b/,
  /\bbook karna\b/,
  /\bbuy karna\b/,
  /\bprice\b/,
  /\bkitn[aeiou]\b/,
]

/**
 * Service categories mentioned across the conversation. A matched
 * store service names its category; a bare category word ("tiktok")
 * counts too — this is interest detection, not price lookup, so no
 * price is ever quoted from it.
 */
export function detectServiceCategories(
  messageTexts: string[],
  entries: StorePriceEntry[],
): Set<ServiceCategory> {
  const found = new Set<ServiceCategory>()
  for (const text of messageTexts) {
    if (!text) continue
    const entry = lookupStorePrice(entries, text)
    if (entry && (entry.category as ServiceCategory)) {
      const category = entry.category as ServiceCategory
      if (category in LABEL_BY_CATEGORY) found.add(category)
    }
    const lower = text.toLowerCase()
    for (const [word, category] of Object.entries(CATEGORY_BY_WORD)) {
      if (new RegExp(`\\b${word}\\b`).test(lower)) found.add(category)
    }
  }
  return found
}

export interface LabelClassificationInput {
  /** Every text message in the conversation(s), both directions. */
  messageTexts: string[]
  /** Delivered orders for this contact. */
  deliveredOrders: number
  /** All non-cancelled orders for this contact. */
  totalOrders: number
  /** An order_placed order with no payment proof. */
  hasUnpaidOrder: boolean
  entries: StorePriceEntry[]
}

/**
 * Deterministic label assignment. A customer keeps every label
 * that still applies — e.g. a TikTok + YouTube customer is BOTH
 * `tiktok_customer` and `youtube_customer` AND
 * `multi_service_customer`.
 */
export function assignLabels(input: LabelClassificationInput): LabelKey[] {
  const labels = new Set<LabelKey>()
  const categories = detectServiceCategories(input.messageTexts, input.entries)
  for (const category of categories) {
    labels.add(LABEL_BY_CATEGORY[category])
  }
  if (categories.size >= 2) labels.add('multi_service_customer')

  const joined = input.messageTexts.join('\n')
  const hasInterest =
    categories.size > 0 ||
    INTEREST_PATTERNS.some((p) => p.test(joined.toLowerCase()))
  if (hasInterest) labels.add('interested_customer')

  const promisedToPay = input.messageTexts.some(
    (t) => detectBusyPaymentIntent(t) === 'payment_pending',
  )
  if (input.hasUnpaidOrder || promisedToPay) labels.add('payment_pending')

  if (input.deliveredOrders >= 1) labels.add('deal_completed')
  if (input.deliveredOrders >= 2) labels.add('repeat_customer')

  // A completed deal supersedes "interested" only in the sense that
  // both stay true — a buyer was interested first. No label is ever
  // removed by this function; removal is the store's sync job.
  return [...LABEL_KEYS].filter((k) => labels.has(k))
}

/** Pure diff: which labels to add / remove to reach `desired`. */
export function diffLabels(
  current: LabelKey[],
  desired: LabelKey[],
): { toAdd: LabelKey[]; toRemove: LabelKey[] } {
  const currentSet = new Set(current)
  const desiredSet = new Set(desired)
  return {
    toAdd: desired.filter((k) => !currentSet.has(k)),
    toRemove: current.filter((k) => !desiredSet.has(k)),
  }
}

/** The transcript + order facts handed to the AI pass. */
export function buildLabelPromptInput(input: LabelClassificationInput): string {
  const lines = input.messageTexts
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(-40)
  return (
    `Conversation (oldest to newest, last ${lines.length} messages):\n` +
    lines.map((l) => `- ${l}`).join('\n') +
    `\nOrders: ${input.totalOrders} total, ${input.deliveredOrders} delivered, ` +
    `unpaid order: ${input.hasUnpaidOrder ? 'yes' : 'no'}.`
  )
}

export type LabelTextGenerator = (
  systemPrompt: string,
  userText: string,
) => Promise<string>

const LABEL_AI_SYSTEM_PROMPT = [
  'You classify a WhatsApp customer into labels. Reply with ONLY a JSON array of label keys, e.g. ["tiktok_customer", "interested_customer"].',
  'Allowed keys: ' + LABEL_KEYS.join(', ') + '.',
  'Rules: a service platform label when the customer asked about or ordered that platform;',
  'multi_service_customer when two or more platforms appear;',
  'payment_pending only when an order is unpaid or the customer promised to pay/confirm later (never when they said they already paid);',
  'interested_customer when they showed buying interest;',
  'deal_completed when at least one order was delivered;',
  'repeat_customer when two or more orders were delivered.',
  'No other text, no explanation.',
].join('\n')

/**
 * Optional AI pass. Returns the rule-based labels on ANY failure —
 * the caller never sees an exception from here.
 */
export async function classifyLabelsWithAi(
  generate: LabelTextGenerator,
  input: LabelClassificationInput,
): Promise<LabelKey[]> {
  const fallback = assignLabels(input)
  try {
    const raw = await generate(LABEL_AI_SYSTEM_PROMPT, buildLabelPromptInput(input))
    const parsed: unknown = JSON.parse(raw.trim())
    if (!Array.isArray(parsed)) return fallback
    const keys = parsed.filter((k): k is LabelKey => isLabelKey(k))
    if (keys.length === 0 && parsed.length > 0) return fallback
    // The AI must not invent labels, and must not drop a
    // payment_pending the order facts prove — merge defensively:
    // AI labels ∪ rule labels that the ORDER FACTS (not text) prove.
    const merged = new Set<LabelKey>(keys)
    if (input.hasUnpaidOrder) merged.add('payment_pending')
    if (input.deliveredOrders >= 1) merged.add('deal_completed')
    if (input.deliveredOrders >= 2) merged.add('repeat_customer')
    return [...LABEL_KEYS].filter((k) => merged.has(k))
  } catch {
    return fallback
  }
}
