/**
 * Webhook order hooks (feature 2) — called from
 * src/app/api/whatsapp/webhook/route.ts AFTER the inbound message
 * is stored. Both hooks are fail-open: they swallow their own
 * errors and log, so a failure here can never break message
 * delivery.
 *
 * (a) Payment proof — an inbound IMAGE in a conversation with an
 *     open `order_placed` order records the image as payment proof
 *     (payment_proof_message_id + payment_proof_at). The status
 *     stays `order_placed` until an agent confirms payment.
 *
 * (b) Order-confirm auto-create — an inbound TEXT matching the
 *     order-confirm intent ("bhej do" / "confirm karo" /
 *     "order confirm") whose conversation's recent customer
 *     messages confidently match a verified service
 *     (lookupStorePrice) auto-creates an `order_placed` order:
 *     quantity 1 unless a quantity is stated, unit price from the
 *     verified list (lowest tier when the service has several).
 *     No confident match → nothing is created. An already-open
 *     order for the same service in the conversation is never
 *     duplicated.
 */
import {
  getStorePrices,
  lookupStorePrice,
  type StorePriceEntry,
} from '../store-prices'
import {
  matchesOrderConfirmIntent,
  parseSalesOrderDetails,
  parseStatedQuantity,
  type SalesOrderDetails,
} from './intent'
import { computeTotal } from './pricing'
import {
  DEFAULT_SALES_SETTINGS,
  loadSalesSettings,
  type SalesSettings,
} from '../sales/settings'
import {
  computeDiscountedTotal,
  type PromoDiscount,
} from '../sales/discounts'
import { normalizePromoCode } from '../sales/promo-codes'
import {
  parseReferralCode,
  referralCodeForContact,
} from '../sales/referrals'
import { isMissingColumnError } from '../sales/db'
import type { Order, OrderStatus } from './types'

export interface OrdersWebhookStore {
  /** Open `order_placed` order in the conversation, if any. */
  findOpenPlacedOrder(conversationId: string): Promise<Order | null>
  /** Open order (placed or payment_done) for the service, if any. */
  findOpenOrderForService(
    conversationId: string,
    serviceName: string,
  ): Promise<Order | null>
  setPaymentProof(
    orderId: string,
    messageId: string,
  ): Promise<void>
  /** Recent customer text bodies, newest last. */
  recentCustomerTexts(
    conversationId: string,
    limit: number,
  ): Promise<string[]>
  createOrder(input: {
    account_id: string
    user_id: string | null
    contact_id: string
    conversation_id: string
    service_name: string
    service_category: string
    quantity: number
    unit_price_rs: number
    total_rs: number
    status: OrderStatus
    /** Agreed discount in Rs (migration 074 columns). */
    discount_rs?: number
    discount_reason?: string | null
    /** Validated promo code, or null. */
    promo_code?: string | null
  }): Promise<Order>
  // --- Sales-discount lookups (Phase 1, all OPTIONAL) ------------
  // A store without them (older fakes, older deploys) simply creates
  // the order with no discount — the order itself never depends on
  // them. The Supabase adapter implements all of them.
  /** The account's sales settings, fail-open to the defaults. */
  getSalesSettings?(accountId: string): Promise<SalesSettings>
  /** A currently redeemable promo-code row, or null. */
  findActivePromoCode?(
    accountId: string,
    code: string,
  ): Promise<{
    id: string
    discount_type: string
    discount_value: number
    uses_count: number
  } | null>
  incrementPromoUses?(promoId: string, currentUses: number): Promise<void>
  /** The contact whose deterministic referral code this is, or null. */
  findContactByReferralCode?(
    accountId: string,
    code: string,
  ): Promise<{ id: string } | null>
  countDeliveredOrders?(
    accountId: string,
    contactId: string,
  ): Promise<number>
  recordReferral?(input: {
    account_id: string
    referrer_contact_id: string
    referred_contact_id: string
    referral_code: string
    discount_rs: number
  }): Promise<void>
}

export async function handleOrderPaymentProof(
  store: OrdersWebhookStore,
  input: {
    conversationId: string
    /** Internal UUID of the stored inbound image message. */
    messageId: string
  },
): Promise<Order | null> {
  try {
    const order = await store.findOpenPlacedOrder(input.conversationId)
    if (!order) return null
    if (order.payment_proof_message_id) return order
    await store.setPaymentProof(order.id, input.messageId)
    return { ...order, payment_proof_message_id: input.messageId }
  } catch (err) {
    console.error('[orders] payment-proof hook failed:', err)
    return null
  }
}

export interface WebhookDiscounts {
  discountRs: number
  discountReason: string | null
  /** Validated promo code, or null when none/invalid. */
  promoCode: string | null
  promoRow: { id: string; uses_count: number } | null
  referrerContactId: string | null
  referralCode: string | null
  /** The Rs amount the referral percent itself removed. */
  referralCutRs: number
}

const NO_DISCOUNTS: WebhookDiscounts = {
  discountRs: 0,
  discountReason: null,
  promoCode: null,
  promoRow: null,
  referrerContactId: null,
  referralCode: null,
  referralCutRs: 0,
}

/**
 * Validate the sales details parsed from the thread against the
 * account's own sales data and price them, server-side — the same
 * rules POST /api/orders enforces (see src/app/api/orders/route.ts):
 *
 * - negotiated percent is CLAMPED to the owner's floor (the bot is
 *   instructed never to offer more; a parsed number above the floor
 *   is clamped, never honoured in full — the webhook cannot reject
 *   an already-agreed order the way the API route can);
 * - a promo code counts only when it is active, unexpired and under
 *   its use limit; an invalid code is ignored, never blocks the order;
 * - loyalty applies automatically when the contact's delivered-order
 *   count reaches the owner's threshold;
 * - a referral code counts only when it belongs to another contact
 *   in this account and referrals are enabled.
 *
 * Never throws — any failure resolves to no discount, so a discount
 * lookup can never cost the customer their order.
 */
export async function resolveWebhookDiscounts(
  store: OrdersWebhookStore,
  input: {
    accountId: string
    contactId: string
    subtotal: number
    details: SalesOrderDetails
  },
): Promise<WebhookDiscounts> {
  try {
    const settings =
      (await store.getSalesSettings?.(input.accountId)) ??
      DEFAULT_SALES_SETTINGS

    let promo: PromoDiscount | null = null
    let promoRow: WebhookDiscounts['promoRow'] = null
    if (input.details.promoCode) {
      const normalized = normalizePromoCode(input.details.promoCode)
      const row = await store.findActivePromoCode?.(
        input.accountId,
        normalized,
      )
      if (
        row &&
        (row.discount_type === 'percent' || row.discount_type === 'flat')
      ) {
        promo = {
          type: row.discount_type,
          value: Number(row.discount_value),
        }
        promoRow = { id: row.id, uses_count: row.uses_count }
      }
    }

    let loyaltyPct: number | null = null
    const delivered =
      (await store.countDeliveredOrders?.(
        input.accountId,
        input.contactId,
      )) ?? 0
    if (
      delivered >= settings.loyalty_min_delivered_orders &&
      settings.loyalty_discount_pct > 0
    ) {
      loyaltyPct = settings.loyalty_discount_pct
    }

    let referralPct: number | null = null
    let referrerContactId: string | null = null
    let referralCode: string | null = null
    if (input.details.referralCode && settings.referral_enabled) {
      const code =
        parseReferralCode(input.details.referralCode) ??
        input.details.referralCode.trim().toUpperCase()
      const referrer = await store.findContactByReferralCode?.(
        input.accountId,
        code,
      )
      if (referrer && referrer.id !== input.contactId) {
        referrerContactId = referrer.id
        referralCode = code
        referralPct = settings.referral_discount_pct
      }
    }

    const negotiatedPct =
      input.details.negotiatedPct != null
        ? Math.min(
            input.details.negotiatedPct,
            settings.negotiation_max_discount_pct,
          )
        : null

    // The referral cut, for the referral record: what the referral
    // percent itself removed (after promo + loyalty).
    const base = computeDiscountedTotal({
      subtotal: input.subtotal,
      promo,
      loyaltyPct,
    })
    const withReferral = computeDiscountedTotal({
      subtotal: input.subtotal,
      promo,
      loyaltyPct,
      referralPct,
    })
    const referralCutRs =
      referrerContactId != null
        ? Math.round((base.totalRs - withReferral.totalRs) * 100) / 100
        : 0

    const full = computeDiscountedTotal({
      subtotal: input.subtotal,
      promo,
      loyaltyPct,
      referralPct,
      negotiatedPct,
    })
    return {
      discountRs: full.discountRs,
      discountReason:
        full.reasons.length > 0 ? full.reasons.join('; ') : null,
      promoCode: promoRow
        ? normalizePromoCode(input.details.promoCode ?? '')
        : null,
      promoRow,
      referrerContactId,
      referralCode,
      referralCutRs,
    }
  } catch (err) {
    console.error(
      '[orders] discount resolution failed (order without discount):',
      err,
    )
    return NO_DISCOUNTS
  }
}

/**
 * What `handleOrderConfirmIntent` returns: the created order plus the
 * sales details agreed in the conversation (Phase 1). The discount
 * itself IS persisted on the stored row (discount_rs /
 * discount_reason / promo_code, migration 074); the three parsed
 * fields ride along on the returned object for callers that need
 * the raw agreement.
 */
export interface OrderConfirmResult extends Order, SalesOrderDetails {}

export async function handleOrderConfirmIntent(
  store: OrdersWebhookStore,
  input: {
    accountId: string
    userId: string | null
    conversationId: string
    contactId: string
    /** Inbound customer text. */
    text: string
    /** Test seam — pass the price list instead of fetching it. */
    priceEntries?: StorePriceEntry[]
  },
): Promise<OrderConfirmResult | null> {
  try {
    if (!matchesOrderConfirmIntent(input.text)) return null

    const entries =
      input.priceEntries ?? (await getStorePrices())
    const recent = await store.recentCustomerTexts(input.conversationId, 5)
    const haystack = [...recent, input.text].join('\n')
    const match = lookupStorePrice(entries, haystack)
    if (!match) return null

    const existing = await store.findOpenOrderForService(
      input.conversationId,
      match.name,
    )
    if (existing) return null

    const quantity = parseStatedQuantity(input.text)
    // Auto-created orders take the lowest verified tier — the agent
    // can correct the tier on the /orders page before confirming.
    const unitPrice = match.prices[0]
    const subtotal = computeTotal(unitPrice, quantity)

    // Sales details agreed in the conversation (discount / promo /
    // referral code), parsed from the recent thread — the discount or
    // code may have been agreed a few messages before the confirm.
    // Validated server-side against the owner's sales settings and
    // persisted on the order (migration 074 columns). A failed
    // lookup resolves to no discount — never blocks the order.
    const details = parseSalesOrderDetails(haystack)
    const discounts = await resolveWebhookDiscounts(store, {
      accountId: input.accountId,
      contactId: input.contactId,
      subtotal,
      details,
    })

    const created = await store.createOrder({
      account_id: input.accountId,
      user_id: input.userId,
      contact_id: input.contactId,
      conversation_id: input.conversationId,
      service_name: match.name,
      service_category: match.category,
      quantity,
      unit_price_rs: unitPrice,
      total_rs: subtotal,
      status: 'order_placed',
      discount_rs: discounts.discountRs,
      discount_reason: discounts.discountReason,
      promo_code: discounts.promoCode,
    })

    // Best-effort side effects, after the order exists — a failure
    // here must never undo the order. A redeemed promo counts once
    // per successful order; a valid referral is recorded as pending
    // (the referrer's own reward is redeemed on their next order —
    // see the referrals API).
    if (discounts.promoRow) {
      try {
        await store.incrementPromoUses?.(
          discounts.promoRow.id,
          discounts.promoRow.uses_count,
        )
      } catch (err) {
        console.error(
          '[orders] failed to increment promo uses_count (order kept):',
          err,
        )
      }
    }
    if (discounts.referrerContactId && discounts.referralCode) {
      try {
        await store.recordReferral?.({
          account_id: input.accountId,
          referrer_contact_id: discounts.referrerContactId,
          referred_contact_id: input.contactId,
          referral_code: discounts.referralCode,
          discount_rs: discounts.referralCutRs,
        })
      } catch (err) {
        console.error(
          '[orders] failed to record referral (order kept):',
          err,
        )
      }
    }

    return { ...created, ...details }
  } catch (err) {
    console.error('[orders] order-confirm hook failed:', err)
    return null
  }
}

/**
 * Supabase adapter for the webhook store. `admin` is the webhook's
 * service-role client (same pattern as the rest of route.ts).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createSupabaseOrdersWebhookStore(admin: any): OrdersWebhookStore {
  return {
    async findOpenPlacedOrder(conversationId: string) {
      const { data, error } = await admin
        .from('orders')
        .select('*')
        .eq('conversation_id', conversationId)
        .eq('status', 'order_placed')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (error || !data) return null
      return data as Order
    },
    async findOpenOrderForService(conversationId: string, serviceName: string) {
      const { data, error } = await admin
        .from('orders')
        .select('*')
        .eq('conversation_id', conversationId)
        .eq('service_name', serviceName)
        .in('status', ['order_placed', 'payment_done'])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (error || !data) return null
      return data as Order
    },
    async setPaymentProof(orderId: string, messageId: string) {
      const { error } = await admin
        .from('orders')
        .update({
          payment_proof_message_id: messageId,
          payment_proof_at: new Date().toISOString(),
        })
        .eq('id', orderId)
        .eq('status', 'order_placed')
      if (error) throw new Error(error.message)
    },
    async recentCustomerTexts(conversationId: string, limit: number) {
      const { data, error } = await admin
        .from('messages')
        .select('content_text')
        .eq('conversation_id', conversationId)
        .eq('sender_type', 'customer')
        .eq('content_type', 'text')
        .not('content_text', 'is', null)
        .order('created_at', { ascending: false })
        .limit(limit)
      if (error || !data) return []
      return (data as { content_text: string }[])
        .map((row) => row.content_text)
        .filter(Boolean)
        .reverse()
    },
    async createOrder(orderInput) {
      // Pre-074 database: the discount columns do not exist yet.
      // Retry without them so auto-orders keep working until the
      // migration is applied; the discount is then simply not
      // recorded (the order itself is still priced correctly).
      const { data, error } = await admin
        .from('orders')
        .insert(orderInput)
        .select('*')
        .single()
      if (!error && data) return data as Order
      if (error && isMissingColumnError(error)) {
        const legacyInput = { ...orderInput }
        delete legacyInput.discount_rs
        delete legacyInput.discount_reason
        delete legacyInput.promo_code
        const retry = await admin
          .from('orders')
          .insert(legacyInput)
          .select('*')
          .single()
        if (!retry.error && retry.data) return retry.data as Order
        throw new Error(retry.error?.message ?? 'order insert failed')
      }
      throw new Error(error?.message ?? 'order insert failed')
    },
    async getSalesSettings(accountId) {
      return loadSalesSettings(admin, accountId)
    },
    async findActivePromoCode(accountId, code) {
      const { data, error } = await admin
        .from('promo_codes')
        .select(
          'id, discount_type, discount_value, expires_at, max_uses, uses_count',
        )
        .eq('account_id', accountId)
        .eq('code', code)
        .eq('is_active', true)
        .maybeSingle()
      if (error || !data) return null
      if (
        data.expires_at &&
        new Date(data.expires_at).getTime() <= Date.now()
      ) {
        return null
      }
      if (
        data.max_uses !== null &&
        data.max_uses !== undefined &&
        data.uses_count >= data.max_uses
      ) {
        return null
      }
      return data as {
        id: string
        discount_type: string
        discount_value: number
        uses_count: number
      }
    },
    async incrementPromoUses(promoId, currentUses) {
      const { error } = await admin
        .from('promo_codes')
        .update({ uses_count: currentUses + 1 })
        .eq('id', promoId)
      if (error) throw new Error(error.message)
    },
    async findContactByReferralCode(accountId, code) {
      // The code is deterministic from a contact id, so the
      // referrer is found by scanning this account's contacts
      // (same approach as POST /api/orders).
      const { data, error } = await admin
        .from('contacts')
        .select('id')
        .eq('account_id', accountId)
      if (error || !data) return null
      return (
        (data as { id: string }[]).find(
          (c) => referralCodeForContact(c) === code,
        ) ?? null
      )
    },
    async countDeliveredOrders(accountId, contactId) {
      const { count, error } = await admin
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .eq('status', 'delivered')
      if (error) return 0
      return count ?? 0
    },
    async recordReferral(referralInput) {
      const { error } = await admin.from('referrals').insert({
        account_id: referralInput.account_id,
        referrer_contact_id: referralInput.referrer_contact_id,
        referred_contact_id: referralInput.referred_contact_id,
        referral_code: referralInput.referral_code,
        discount_rs: referralInput.discount_rs,
        status: 'pending',
      })
      if (error) throw new Error(error.message)
    },
  }
}
