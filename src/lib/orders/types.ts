/**
 * Order types (feature 2).
 *
 * An order is priced ONLY from the verified store price list
 * (src/lib/store-prices.ts). `total_rs` is always
 * `unit_price_rs * quantity`, computed server-side — the client
 * never supplies a total.
 */

export type OrderStatus =
  | 'order_placed'
  | 'payment_done'
  | 'delivered'
  | 'cancelled'

export const ORDER_STATUSES: readonly OrderStatus[] = [
  'order_placed',
  'payment_done',
  'delivered',
  'cancelled',
]

/** Statuses an order can still move out of. */
export const OPEN_ORDER_STATUSES: readonly OrderStatus[] = [
  'order_placed',
  'payment_done',
]

export function isOrderStatus(value: unknown): value is OrderStatus {
  return (
    typeof value === 'string' &&
    (ORDER_STATUSES as readonly string[]).includes(value)
  )
}

export function isOpenOrderStatus(status: OrderStatus): boolean {
  return (OPEN_ORDER_STATUSES as readonly string[]).includes(status)
}

export interface Order {
  id: string
  account_id: string
  user_id: string | null
  contact_id: string
  conversation_id: string | null
  service_name: string
  service_category: string | null
  quantity: number
  unit_price_rs: number
  total_rs: number
  status: OrderStatus
  /** Discount applied to this order in Rs (server-validated). */
  discount_rs: number
  /** Human-readable discount reasons, or null when none applied. */
  discount_reason: string | null
  /** Promo code redeemed on this order (uppercase), if any. */
  promo_code: string | null
  /** Bundle sold on this order, if any. */
  bundle_id: string | null
  /**
   * Amount of this order paid from the customer wallet (store
   * credit). Amount due = total_rs - discount_rs -
   * wallet_deducted_rs. Optional: pre-075 rows have no column.
   */
  wallet_deducted_rs?: number
  payment_proof_message_id: string | null
  payment_proof_at: string | null
  /**
   * Part 3: true when the order was created from an
   * owner-confirmed payment screenshot but the deal could not be
   * verified against the store price list — the owner must review
   * the service / price in /orders. The order still counts as
   * order_placed; only the flag (and review_reason) mark it.
   * Optional: pre-migration rows have no column.
   */
  needs_review?: boolean
  /** Human-readable reason the order needs review, or null. */
  review_reason?: string | null
  created_at: string
  updated_at: string
  /** Embedded by list/detail queries. */
  contact?: {
    id: string
    name?: string | null
    phone: string
  } | null
}

/** Row shape for creating an order — totals are derived, never input. */
export interface NewOrderInput {
  contact_id: string
  conversation_id?: string | null
  /** Exact verified service name (must match a store-price entry). */
  service_name: string
  service_category?: string | null
  quantity?: number
  /**
   * Unit price in Rs. Must be one of the verified tiers for the
   * service; when the service has a single tier it may be omitted.
   */
  unit_price_rs?: number
  /** Bundle to sell instead of a single service (see bundle_id). */
  bundle_id?: string | null
  /** Promo code to redeem (normalized uppercase server-side). */
  promo_code?: string | null
  /** Apply the account's loyalty discount (requires enough delivered orders). */
  loyalty_apply?: boolean
  /** Referral code of the customer who referred this buyer. */
  referral_code?: string | null
  /** Negotiated percent off (must be <= sales_settings ceiling). */
  negotiated_pct?: number | null
  /**
   * Apply the contact's wallet balance to this order (up to the
   * amount due). Fail-open: any wallet failure leaves the order
   * as-is with wallet_deducted_rs 0.
   */
  wallet_apply?: boolean
}
