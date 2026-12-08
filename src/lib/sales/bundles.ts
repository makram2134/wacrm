/**
 * Bundle validation (AI Sales Engine, Phase 1) — pure functions.
 *
 * A bundle's `items` must all be real store services at verified
 * tier prices (src/lib/store-prices.ts). The bundle's selling
 * price is admin-set (`bundle_price_rs`) and is never computed
 * from the items — the items only prove the bundle is made of
 * real services.
 */
import type { StorePriceEntry } from '../store-prices'
import { findVerifiedService } from '../orders/pricing'

export interface BundleItem {
  service_name: string
  quantity: number
  unit_price_rs: number
}

export interface BundleLike {
  bundle_price_rs: number
  items?: unknown
}

/**
 * Validate bundle items against the verified store price list.
 * Every item's service_name must exactly match a verified entry
 * and its unit_price_rs must be one of that service's tiers.
 */
export function validateBundleItems(
  items: unknown,
  entries: StorePriceEntry[],
): { ok: true; items: BundleItem[] } | { ok: false; errors: string[] } {
  const errors: string[] = []
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, errors: ['items must be a non-empty array'] }
  }

  const cleaned: BundleItem[] = []
  items.forEach((raw, index) => {
    const label = `items[${index}]`
    if (!raw || typeof raw !== 'object') {
      errors.push(`${label} must be an object`)
      return
    }
    const item = raw as Record<string, unknown>
    const serviceName =
      typeof item.service_name === 'string' ? item.service_name.trim() : ''
    if (!serviceName) {
      errors.push(`${label}.service_name is required`)
      return
    }
    const entry = findVerifiedService(entries, serviceName)
    if (!entry) {
      errors.push(`${label}.service_name "${serviceName}" is not a verified store service`)
      return
    }
    const quantity = item.quantity
    if (
      typeof quantity !== 'number' ||
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > 999
    ) {
      errors.push(`${label}.quantity must be a whole number from 1 to 999`)
      return
    }
    const unitPrice = item.unit_price_rs
    if (
      typeof unitPrice !== 'number' ||
      !Number.isFinite(unitPrice) ||
      !entry.prices.includes(unitPrice)
    ) {
      errors.push(
        `${label}.unit_price_rs must be a verified price for "${entry.name}"`,
      )
      return
    }
    cleaned.push({
      service_name: entry.name,
      quantity,
      unit_price_rs: unitPrice,
    })
  })

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, items: cleaned }
}

/**
 * The price a bundle sells for — the admin-set `bundle_price_rs`.
 * Never computed from the items.
 */
export function resolveBundlePrice(bundle: BundleLike): number {
  return bundle.bundle_price_rs
}
