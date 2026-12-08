/**
 * Customer labels & categories (Feature 6) — the CANONICAL label
 * taxonomy for the wacrm AI-automation batch.
 *
 * Every worker reads this module; nobody invents a label key
 * elsewhere. A label is stored as a row in the EXISTING `tags`
 * table (one row per account, `tags.name` = the label key) and
 * attached through the EXISTING `contact_tags` join — no new
 * tables. That reuse is deliberate: the Contacts page, the tag
 * filter RPC (migration 025), the tag APIs and the auto-tagging
 * enrichment all already understand tags, so labels show up in
 * the contacts list, in filters and in bulk selection with no
 * parallel system to keep in sync.
 *
 * Labels are per-account: `tags.account_id` scopes the tag row,
 * and `contact_tags` only ever links contacts of the same account
 * (enforced by tag-write.ts ownership checks and RLS).
 *
 * Assignment rules live in src/lib/labels/classify.ts (deterministic
 * rules over the full conversation + order history, with an optional
 * AI pass); persistence in src/lib/labels/store.ts.
 */

export const LABEL_KEYS = [
  'tiktok_customer',
  'youtube_customer',
  'instagram_customer',
  'facebook_customer',
  'multi_service_customer',
  'payment_pending',
  'interested_customer',
  'deal_completed',
  'repeat_customer',
] as const

export type LabelKey = (typeof LABEL_KEYS)[number]

export function isLabelKey(value: unknown): value is LabelKey {
  return typeof value === 'string' && (LABEL_KEYS as readonly string[]).includes(value)
}

export interface LabelDefinition {
  key: LabelKey
  /** Display name shown on the contacts list and filter buttons. */
  name: string
  /** Chip colour for the contacts list. */
  color: string
  description: string
}

export const LABEL_DEFINITIONS: LabelDefinition[] = [
  {
    key: 'tiktok_customer',
    name: 'TikTok Customer',
    color: '#fe2c55',
    description: 'Interested in, or ordered, a TikTok service.',
  },
  {
    key: 'youtube_customer',
    name: 'YouTube Customer',
    color: '#ff0000',
    description: 'Interested in, or ordered, a YouTube service.',
  },
  {
    key: 'instagram_customer',
    name: 'Instagram Customer',
    color: '#e1306c',
    description: 'Interested in, or ordered, an Instagram service.',
  },
  {
    key: 'facebook_customer',
    name: 'Facebook Customer',
    color: '#1877f2',
    description: 'Interested in, or ordered, a Facebook service.',
  },
  {
    key: 'multi_service_customer',
    name: 'Multi-Service Customer',
    color: '#8b5cf6',
    description: 'Interested in services from two or more platforms.',
  },
  {
    key: 'payment_pending',
    name: 'Payment Pending',
    color: '#f59e0b',
    description: 'An order is placed but unpaid, or the customer promised to pay / confirm later.',
  },
  {
    key: 'interested_customer',
    name: 'Interested Customer',
    color: '#22c55e',
    description: 'Asked about a service or showed buying interest, no order yet.',
  },
  {
    key: 'deal_completed',
    name: 'Deal Completed',
    color: '#0ea5e9',
    description: 'At least one order delivered.',
  },
  {
    key: 'repeat_customer',
    name: 'Repeat Customer',
    color: '#14b8a6',
    description: 'Two or more orders delivered — came back and bought again.',
  },
]

export const LABEL_BY_KEY: Record<LabelKey, LabelDefinition> = Object.fromEntries(
  LABEL_DEFINITIONS.map((d) => [d.key, d]),
) as Record<LabelKey, LabelDefinition>

/** Display name for a label key (falls back to the raw key). */
export function labelDisplayName(key: string): string {
  return isLabelKey(key) ? LABEL_BY_KEY[key].name : key
}

/** Chip colour for a label key (falls back to the default tag blue). */
export function labelColor(key: string): string {
  return isLabelKey(key) ? LABEL_BY_KEY[key].color : '#3b82f6'
}

/**
 * The service-category labels — the ones with filter buttons on the
 * Contacts page (TikTok → only TikTok customers, and so on,
 * including Multi-Service).
 */
export const SERVICE_LABEL_KEYS: LabelKey[] = [
  'tiktok_customer',
  'youtube_customer',
  'instagram_customer',
  'facebook_customer',
  'multi_service_customer',
]

/** Tag row name stored in `tags.name` for a label — the key itself. */
export function labelTagName(key: LabelKey): string {
  return key
}
