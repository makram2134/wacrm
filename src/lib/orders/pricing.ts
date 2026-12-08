/**
 * Server-side order pricing (feature 2).
 *
 * Every price comes from the verified store price list
 * (src/lib/store-prices.ts). The client picks a service (and, when
 * the service has several tiers, a tier); the server re-resolves
 * the price from the list and computes the total. A client-supplied
 * total is never read, and a unit price that is not one of the
 * service's verified tiers is rejected.
 */
import type { StorePriceEntry } from '../store-prices'
import {
  computeDiscountedTotal,
  type DiscountInput,
  type PromoDiscount,
} from '../sales/discounts'

export interface ResolvedPricing {
  serviceName: string
  serviceCategory: string
  unitPriceRs: number
  quantity: number
  totalRs: number
}

/** A resolved pricing with server-validated discounts applied. */
export interface DiscountedPricing extends ResolvedPricing {
  /** Discount in Rs (0 when nothing applied). */
  discountRs: number
  /** Human-readable discount reasons, or null when none applied. */
  discountReason: string | null
  /** Amount due: totalRs - discountRs, never below 0. */
  totalAfterDiscountRs: number
}

export interface PricingError {
  error: string
}

function normalizeName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase()
}

/** Exact (case-insensitive) match on the verified service name. */
export function findVerifiedService(
  entries: StorePriceEntry[],
  serviceName: string,
): StorePriceEntry | null {
  const wanted = normalizeName(serviceName)
  if (!wanted) return null
  return (
    entries.find((e) => normalizeName(e.name) === wanted) ?? null
  )
}

export function computeTotal(unitPriceRs: number, quantity: number): number {
  return unitPriceRs * quantity
}

export interface DiscountSpec {
  promo?: PromoDiscount | null
  loyaltyPct?: number | null
  referralPct?: number | null
  negotiatedPct?: number | null
}

/**
 * Resolve the verified tier pricing first (same rules as
 * resolveOrderPricing — client prices are never trusted), then
 * apply the already server-validated discounts. The caller must
 * have validated the promo / loyalty / referral / negotiated
 * inputs against sales_settings and the database before calling
 * this — this function only does the math.
 */
export function resolveDiscountedPricing(
  entries: StorePriceEntry[],
  input: {
    service_name: string
    quantity?: number
    unit_price_rs?: number
  },
  discounts: DiscountSpec = {},
): DiscountedPricing | PricingError {
  const resolved = resolveOrderPricing(entries, input)
  if ('error' in resolved) return resolved

  const discountInput: DiscountInput = {
    subtotal: resolved.totalRs,
    promo: discounts.promo ?? null,
    loyaltyPct: discounts.loyaltyPct ?? null,
    referralPct: discounts.referralPct ?? null,
    negotiatedPct: discounts.negotiatedPct ?? null,
  }
  const discounted = computeDiscountedTotal(discountInput)

  return {
    ...resolved,
    discountRs: discounted.discountRs,
    discountReason:
      discounted.reasons.length > 0 ? discounted.reasons.join('; ') : null,
    totalAfterDiscountRs: discounted.totalRs,
  }
}

/**
 * Resolve + validate an order's pricing against the verified list.
 * Returns the resolved pricing (with the server-computed total) or
 * a machine-readable error — never a client-supplied number.
 */
export function resolveOrderPricing(
  entries: StorePriceEntry[],
  input: {
    service_name: string
    quantity?: number
    unit_price_rs?: number
  },
): ResolvedPricing | PricingError {
  const quantity = input.quantity ?? 1
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999) {
    return { error: 'invalid_quantity' }
  }

  const entry = findVerifiedService(entries, input.service_name)
  if (!entry) {
    return { error: 'unknown_service' }
  }

  let unitPrice: number
  if (input.unit_price_rs === undefined) {
    // Only unambiguous when the service has a single verified tier.
    if (entry.prices.length !== 1) {
      return { error: 'unit_price_required' }
    }
    unitPrice = entry.prices[0]
  } else {
    if (
      typeof input.unit_price_rs !== 'number' ||
      !Number.isFinite(input.unit_price_rs) ||
      !entry.prices.includes(input.unit_price_rs)
    ) {
      return { error: 'invalid_unit_price' }
    }
    unitPrice = input.unit_price_rs
  }

  return {
    serviceName: entry.name,
    serviceCategory: entry.category,
    unitPriceRs: unitPrice,
    quantity,
    totalRs: computeTotal(unitPrice, quantity),
  }
}
