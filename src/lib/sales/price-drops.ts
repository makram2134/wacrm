/**
 * Price-drop detection (AI Sales Engine, Phase 1) — pure.
 *
 * Compares the live store price list against the account's last
 * seen prices (`price_snapshots`, migration 074) and returns the
 * services whose live lowest price dropped below the snapshot.
 * A drop is worth telling past askers about; an unchanged or
 * risen price is not a drop.
 */
import type { StorePriceEntry } from '../store-prices'

export interface PriceSnapshot {
  service_name: string
  price_rs: number
}

export interface PriceDrop {
  serviceName: string
  oldPriceRs: number
  newPriceRs: number
}

/**
 * Snapshots may arrive as DB rows (array) or as a map keyed by
 * service name. Returns one entry per dropped service.
 */
export function diffPriceDrops(
  liveEntries: StorePriceEntry[],
  snapshots: PriceSnapshot[] | Record<string, number>,
): PriceDrop[] {
  const snapshotByName = new Map<string, number>()
  if (Array.isArray(snapshots)) {
    for (const row of snapshots) {
      if (!row || typeof row.service_name !== 'string') continue
      if (typeof row.price_rs !== 'number' || !Number.isFinite(row.price_rs)) {
        continue
      }
      snapshotByName.set(row.service_name, row.price_rs)
    }
  } else if (snapshots && typeof snapshots === 'object') {
    for (const [name, price] of Object.entries(snapshots)) {
      if (typeof price === 'number' && Number.isFinite(price)) {
        snapshotByName.set(name, price)
      }
    }
  }

  const drops: PriceDrop[] = []
  for (const entry of liveEntries) {
    const oldPrice = snapshotByName.get(entry.name)
    if (oldPrice === undefined) continue
    const newPrice = Math.min(...entry.prices)
    if (newPrice < oldPrice) {
      drops.push({ serviceName: entry.name, oldPriceRs: oldPrice, newPriceRs: newPrice })
    }
  }
  return drops
}
