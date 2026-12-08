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
import { matchesOrderConfirmIntent, parseStatedQuantity } from './intent'
import { computeTotal } from './pricing'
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
  }): Promise<Order>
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
): Promise<Order | null> {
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
    return await store.createOrder({
      account_id: input.accountId,
      user_id: input.userId,
      contact_id: input.contactId,
      conversation_id: input.conversationId,
      service_name: match.name,
      service_category: match.category,
      quantity,
      unit_price_rs: unitPrice,
      total_rs: computeTotal(unitPrice, quantity),
      status: 'order_placed',
    })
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
      const { data, error } = await admin
        .from('orders')
        .insert(orderInput)
        .select('*')
        .single()
      if (error || !data) {
        throw new Error(error?.message ?? 'order insert failed')
      }
      return data as Order
    },
  }
}
