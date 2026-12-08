/**
 * Webhook hook: service-link → manual-order queue entry (Feature 9).
 *
 * Called from src/app/api/whatsapp/webhook/route.ts AFTER the inbound
 * message is stored, in the text branch next to the order-confirm
 * hook. Fail-open by design: it swallows its own errors and logs,
 * so a failure here can never break message delivery.
 *
 * Rule: when a payment is confirmed for an order (status
 * `payment_done`) and the customer then sends a service link (a URL
 * in a message after payment), create a manual-order queue entry
 * for that order — one entry per order, the latest link wins.
 *
 * This hook NEVER consumes or reclassifies the message: the text
 * still flows on to flows / automations / AI exactly as before,
 * and the FAQ payment guard (PAYMENT_CONFIRMATION_RE) and the
 * voice-ordering payment guard are untouched. A payment-confirmation
 * message with no link creates nothing; a link sent before payment
 * (no `payment_done` order yet) creates nothing.
 */

import { detectServiceLink } from './link-detection'
import { isMissingTableError } from '@/lib/sales/db'
import type { ManualOrder, ServiceLinkType } from './types'

export interface SmmWebhookStore {
  /** Latest `payment_done` order in the conversation, if any. */
  findLatestPaidOrder(
    conversationId: string,
  ): Promise<{
    id: string
    service_name: string | null
  } | null>
  /** Existing queue entry for the order, if any. */
  findManualOrderByOrderId(orderId: string): Promise<ManualOrder | null>
  insertManualOrder(input: {
    account_id: string
    order_id: string
    contact_id: string
    conversation_id: string
    service_name: string | null
    service_link: string
    service_type: ServiceLinkType
    status: 'awaiting_order_id'
  }): Promise<ManualOrder>
  updateManualOrderLink(
    id: string,
    input: { service_link: string; service_type: ServiceLinkType },
  ): Promise<void>
}

/**
 * Queue a manual order from an inbound text message. Returns the
 * created / updated queue entry, or null when there is no service
 * link, no confirmed payment, or the entry is already terminal
 * (a completed / partial / canceled entry is never resurrected by
 * a re-sent link).
 */
export async function handleServiceLinkMessage(
  store: SmmWebhookStore,
  input: {
    accountId: string
    conversationId: string
    contactId: string
    /** Inbound customer text. */
    text: string
  },
): Promise<ManualOrder | null> {
  try {
    const link = detectServiceLink(input.text)
    if (!link) return null

    const paidOrder = await store.findLatestPaidOrder(input.conversationId)
    if (!paidOrder) return null

    const existing = await store.findManualOrderByOrderId(paidOrder.id)
    if (existing) {
      // Terminal entries stay terminal — a re-sent link never
      // re-opens a finished order.
      if (
        existing.status === 'completed' ||
        existing.status === 'partial' ||
        existing.status === 'canceled'
      ) {
        return existing
      }
      // Latest link wins; the queue status (e.g. `placed` with a
      // saved panel Order ID) is left alone.
      if (
        existing.service_link !== link.url ||
        existing.service_type !== link.serviceType
      ) {
        await store.updateManualOrderLink(existing.id, {
          service_link: link.url,
          service_type: link.serviceType,
        })
      }
      return {
        ...existing,
        service_link: link.url,
        service_type: link.serviceType,
      }
    }

    return await store.insertManualOrder({
      account_id: input.accountId,
      order_id: paidOrder.id,
      contact_id: input.contactId,
      conversation_id: input.conversationId,
      service_name: paidOrder.service_name,
      service_link: link.url,
      service_type: link.serviceType,
      status: 'awaiting_order_id',
    })
  } catch (err) {
    // Fail-open: a missing manual_orders table (migration not yet
    // applied) or any DB error just means "no queue entry" — the
    // message itself is unaffected.
    if (isMissingTableError(err)) return null
    console.error('[smm] service-link hook failed:', err)
    return null
  }
}

/**
 * Supabase adapter for the webhook store. `admin` is the webhook's
 * service-role client (same pattern as the orders webhook store).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createSupabaseSmmWebhookStore(admin: any): SmmWebhookStore {
  return {
    async findLatestPaidOrder(conversationId: string) {
      const { data, error } = await admin
        .from('orders')
        .select('id, service_name')
        .eq('conversation_id', conversationId)
        .eq('status', 'payment_done')
        .order('updated_at', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (error || !data) return null
      return data as { id: string; service_name: string | null }
    },
    async findManualOrderByOrderId(orderId: string) {
      const { data, error } = await admin
        .from('manual_orders')
        .select('*')
        .eq('order_id', orderId)
        .maybeSingle()
      if (error) {
        if (isMissingTableError(error)) return null
        throw new Error(error.message)
      }
      return (data as ManualOrder | null) ?? null
    },
    async insertManualOrder(manualInput) {
      const { data, error } = await admin
        .from('manual_orders')
        .insert(manualInput)
        .select('*')
        .single()
      if (error) throw new Error(error.message)
      return data as ManualOrder
    },
    async updateManualOrderLink(id, linkInput) {
      const { error } = await admin
        .from('manual_orders')
        .update({
          service_link: linkInput.service_link,
          service_type: linkInput.service_type,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
      if (error) throw new Error(error.message)
    },
  }
}
