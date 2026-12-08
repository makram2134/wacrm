/**
 * Payment receipts (Phase 2, feature 5).
 *
 * Pure text building + the 24-hour customer-service window check.
 * This module never sends anything: the status-transition route
 * ([id]/route.ts) does the Meta send, best-effort, after a
 * transition to payment_done succeeds.
 *
 * A receipt is free-form text, so it may only go out inside Meta's
 * 24-hour window (measured from the customer's last inbound
 * message). Outside the window the route skips silently — receipts
 * need no template, and skipping is the honest behaviour.
 */
import { getT, type TranslateValues } from '@/lib/i18n/translate'
import { formatOrderTotal } from '@/lib/orders/format'
import { orderAmountDue, translateWithFallback } from '@/lib/orders/tracking'

const NAMESPACE = 'Payments.receipts'
const t = getT(NAMESPACE)

function tx(key: string, fallback: string, values?: TranslateValues): string {
  return translateWithFallback(t, NAMESPACE, key, fallback, values)
}

/** Order fields a receipt needs (structural — no Order import so the
 *  wallet column added by migration 075 is optional here). */
export interface ReceiptOrder {
  id: string
  service_name: string
  quantity: number
  total_rs: number
  discount_rs: number
  wallet_deducted_rs?: number | null
  created_at: string
}

/** Meta's customer-service window for free-form text: 24 hours. */
export const RECEIPT_WINDOW_MS = 24 * 60 * 60 * 1000

/**
 * True when the customer's last inbound message is still inside
 * the 24h window at `now` (defaults to now). A timestamp up to a
 * minute in the future (clock skew) still counts as inside.
 */
export function isWithin24hWindow(
  lastInboundAt: Date,
  now: Date = new Date()
): boolean {
  const diffMs = now.getTime() - lastInboundAt.getTime()
  return diffMs >= -60_000 && diffMs <= RECEIPT_WINDOW_MS
}

/**
 * Build the receipt text for a paid order. Amount paid is the
 * amount due (total - discount - wallet credit) — the payment just
 * confirmed covers exactly that. `contactName` is accepted for
 * callers that address the customer; the receipt format itself
 * carries no greeting, so it is currently unused.
 */
export function buildReceiptText(args: {
  order: ReceiptOrder
  contactName?: string | null
}): string {
  const { order } = args
  const amountDue = orderAmountDue(order)
  const date = new Date(order.created_at).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })
  const qty = order.quantity > 1 ? order.quantity : 1

  return [
    tx('title', '🧾 Receipt — Order #{orderId}', {
      orderId: order.id.slice(0, 8),
    }),
    tx('service', 'Service: {service} x{qty}', {
      service: order.service_name,
      qty,
    }),
    tx('amountPaid', 'Amount paid: {amount}', {
      amount: formatOrderTotal(amountDue),
    }),
    tx('date', 'Date: {date}', { date }),
  ].join('\n')
}
