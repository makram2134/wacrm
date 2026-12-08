/**
 * Voice ordering (Phase 4, feature 14) — a customer sends a voice
 * note to order; the AI transcribes it (existing Gemini
 * transcription) and this hook creates an ORDER DRAFT for the
 * agent to confirm.
 *
 * NEVER auto-confirms an order, NEVER creates a real order from a
 * voice note. A draft is only ever a draft: the agent confirms it
 * (POST /api/experience/order-drafts/[id]/confirm) and only then
 * does a real order exist, priced from the verified store list.
 *
 * Payment confirmations MUST fall through untouched: a voice note
 * saying "payment kar di" is not an order, it belongs to the
 * existing AI / payment flow. The guard below is a copy of the
 * PAYMENT_CONFIRMATION_RE from src/lib/marketing/inbound-menu.ts
 * (not exported there) — keep the two in sync.
 */
import {
  getStorePrices,
  lookupStorePrice,
  type StorePriceEntry,
} from '../store-prices'

/**
 * Duplicated from src/lib/marketing/inbound-menu.ts
 * PAYMENT_CONFIRMATION_RE (not exported there — do not "fix" by
 * importing; the copy is deliberate). "payment kar di hai" /
 * "payment bhej di" / "screenshot bhej di" — the customer is
 * CONFIRMING a payment, not ordering.
 */
export const VOICE_ORDER_PAYMENT_CONFIRMATION_RE =
  /\b(payment|paid|paisa|paisay|screenshot|amount)\b[\s\S]{0,40}\b(kar di(ya|a)?|bhej di(ya|a)?|de di(ya|a)?|done|ho ?ga(y|ya|i)|sent|paid)\b/i

/** Order verbs (English + Roman Urdu). A service mention alone
 *  is NOT an order — "TikTok likes ki price kya hai?" must fall
 *  through to the AI. */
export const ORDER_VERB_RE =
  /\b(order|buy|purchase|book|chahiye|chaahiye|lena|len|want|need|de\s?do|place an order)\b/i

export interface VoiceOrderItem {
  service_name: string
  service_category: string
  quantity: number
  /** Lowest verified tier — an estimate. The agent picks the tier
   *  at confirm time when a service has several prices. */
  unit_price_rs: number
  total_rs: number
  /** True when the service has several verified prices. */
  price_tier_choice_needed: boolean
}

export type VoiceOrderReason =
  | 'matched'
  | 'payment_confirmation'
  | 'no_order_verb'
  | 'unknown_service'

export interface VoiceOrderDetection {
  isOrder: boolean
  reason: VoiceOrderReason
  items: VoiceOrderItem[]
  service: StorePriceEntry | null
}

/**
 * Quantity from a "2x TikTok 1000 Likes" style multiplier.
 * Anything else is one order of the service as named (the "1000"
 * in "TikTok 1000 Likes" is part of the service name, not a
 * quantity — never parse it as one).
 */
export function extractVoiceOrderQuantity(text: string): number {
  const m = text.match(/\b(\d{1,3})\s*(?:x|×|times)\b/i)
  if (!m) return 1
  const n = Number.parseInt(m[1], 10)
  if (!Number.isFinite(n) || n < 1) return 1
  return Math.min(n, 999)
}

/**
 * Pure detection: payment confirmation? order verb? known
 * service? Prices come only from the verified store list —
 * an unknown service is never priced or drafted.
 */
export function detectVoiceOrder(
  transcript: string,
  prices: StorePriceEntry[],
): VoiceOrderDetection {
  const text = (transcript ?? '').trim()
  if (!text) {
    return { isOrder: false, reason: 'no_order_verb', items: [], service: null }
  }
  if (VOICE_ORDER_PAYMENT_CONFIRMATION_RE.test(text)) {
    return { isOrder: false, reason: 'payment_confirmation', items: [], service: null }
  }
  if (!ORDER_VERB_RE.test(text)) {
    return { isOrder: false, reason: 'no_order_verb', items: [], service: null }
  }
  const service = lookupStorePrice(prices, text)
  if (!service) {
    return { isOrder: false, reason: 'unknown_service', items: [], service: null }
  }
  const quantity = extractVoiceOrderQuantity(text)
  const unitPrice = service.prices[0]
  const item: VoiceOrderItem = {
    service_name: service.name,
    service_category: service.category,
    quantity,
    unit_price_rs: unitPrice,
    total_rs: unitPrice * quantity,
    price_tier_choice_needed: service.prices.length > 1,
  }
  return { isOrder: true, reason: 'matched', items: [item], service }
}

/** The only DB access the hook needs — small on purpose so tests
 *  can inject a fake without touching Supabase. */
export interface VoiceOrderingStore {
  /** An open (draft) order draft for this contact + service, or null. */
  findOpenDraft(
    contactId: string,
    serviceName: string,
  ): Promise<{ id: string } | null>
  /** Insert a draft row; returns its id, or null on failure. */
  createDraft(input: {
    accountId: string
    contactId: string
    conversationId: string
    items: VoiceOrderItem[]
    transcript: string
  }): Promise<{ id: string } | null>
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createSupabaseVoiceOrderingStore(admin: any): VoiceOrderingStore {
  return {
    async findOpenDraft(contactId: string, serviceName: string) {
      const { data, error } = await admin
        .from('order_drafts')
        .select('id, items')
        .eq('contact_id', contactId)
        .eq('status', 'draft')
        .order('created_at', { ascending: false })
        .limit(10)
      if (error || !data) return null
      // Items are JSONB — the service match is on the first item.
      const row = (data as { id: string; items?: VoiceOrderItem[] }[]).find(
        (r) => r.items?.[0]?.service_name === serviceName,
      )
      return row ? { id: row.id } : null
    },
    async createDraft(input) {
      const { data, error } = await admin
        .from('order_drafts')
        .insert({
          account_id: input.accountId,
          contact_id: input.contactId,
          conversation_id: input.conversationId,
          items: input.items,
          source: 'voice',
          status: 'draft',
          transcript: input.transcript,
        })
        .select('id')
        .single()
      if (error || !data) return null
      return data as { id: string }
    },
  }
}

export interface VoiceOrderHookDeps {
  db: VoiceOrderingStore
  accountId: string
  conversationId: string
  contactId: string
  /** Gemini transcript of the customer's voice note. */
  transcript: string
  /** Injectable for tests; defaults to the verified store list. */
  getPrices?: () => Promise<StorePriceEntry[]>
}

export type VoiceOrderHookResult =
  | { created: true; draftId: string }
  | { created: false; reason: VoiceOrderReason | 'duplicate_open_draft' | 'draft_store_failed' | 'missing_table' }

/**
 * Create an ORDER DRAFT from a transcribed voice note — or do
 * nothing, with the reason why. Fail-open by design: this never
 * throws, so a voice-ordering failure can never break message
 * delivery or the AI reply. It also never sends anything to the
 * customer and never touches a payment confirmation.
 */
export async function handleVoiceOrderTranscript(
  deps: VoiceOrderHookDeps,
): Promise<VoiceOrderHookResult> {
  try {
    const prices = await (deps.getPrices ?? getStorePrices)()
    const detection = detectVoiceOrder(deps.transcript, prices)
    if (!detection.isOrder || !detection.service) {
      return { created: false, reason: detection.reason }
    }
    const existing = await deps.db.findOpenDraft(
      deps.contactId,
      detection.service.name,
    )
    if (existing) {
      return { created: false, reason: 'duplicate_open_draft' }
    }
    const draft = await deps.db.createDraft({
      accountId: deps.accountId,
      contactId: deps.contactId,
      conversationId: deps.conversationId,
      items: detection.items,
      transcript: deps.transcript.trim(),
    })
    if (!draft) {
      return { created: false, reason: 'draft_store_failed' }
    }
    return { created: true, draftId: draft.id }
  } catch (err) {
    // A missing order_drafts table (migration not applied yet)
    // reads as "not available", never a crash.
    const message = err instanceof Error ? err.message : ''
    if (
      message.includes('does not exist') ||
      message.includes('Could not find the table')
    ) {
      console.warn('[voice ordering] order_drafts table missing:', message)
      return { created: false, reason: 'missing_table' }
    }
    console.error('[voice ordering] failed (continuing):', err)
    return { created: false, reason: 'draft_store_failed' }
  }
}
