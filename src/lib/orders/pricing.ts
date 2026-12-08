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

export interface ResolvedPricing {
  serviceName: string
  serviceCategory: string
  unitPriceRs: number
  quantity: number
  totalRs: number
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
