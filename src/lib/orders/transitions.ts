/**
 * Server-side order status transitions (feature 2).
 *
 *   order_placed  -> payment_done  (needs payment proof OR an
 *                    explicit agent confirm)
 *   payment_done  -> delivered
 *   any open status -> cancelled
 *
 * `delivered` and `cancelled` are terminal. Pure logic — no I/O —
 * so the API route and the webhook share the exact same rules.
 */
import type { OrderStatus } from './types'
import { isOpenOrderStatus } from './types'

export interface TransitionCheck {
  ok: boolean
  /** Machine-readable reason when `ok` is false. */
  reason?: string
}

export interface TransitionContext {
  /** True when the order has a payment-proof image attached. */
  hasPaymentProof: boolean
  /** True when the acting agent explicitly confirmed payment. */
  explicitConfirm: boolean
}

export function canTransition(
  from: OrderStatus,
  to: OrderStatus,
  ctx: TransitionContext,
): TransitionCheck {
  if (from === to) {
    return { ok: false, reason: 'already_in_status' }
  }
  if (!isOpenOrderStatus(from)) {
    return { ok: false, reason: 'order_is_closed' }
  }
  if (to === 'cancelled') {
    return { ok: true }
  }
  if (from === 'order_placed' && to === 'payment_done') {
    if (!ctx.hasPaymentProof && !ctx.explicitConfirm) {
      return { ok: false, reason: 'payment_proof_or_confirm_required' }
    }
    return { ok: true }
  }
  if (from === 'payment_done' && to === 'delivered') {
    return { ok: true }
  }
  return { ok: false, reason: 'invalid_transition' }
}

/**
 * Pipeline stage name an order status mirrors to. `cancelled` has
 * no stage — the deal keeps its stage and flips to status 'lost'.
 */
export function orderStatusToStageName(
  status: OrderStatus,
): 'Order Placed' | 'Payment Done' | 'Completed' | null {
  switch (status) {
    case 'order_placed':
      return 'Order Placed'
    case 'payment_done':
      return 'Payment Done'
    case 'delivered':
      return 'Completed'
    case 'cancelled':
      return null
  }
}
