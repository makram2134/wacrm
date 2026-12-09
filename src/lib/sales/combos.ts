/**
 * Related-service combos (AI Sales Engine, Phase 1) — pure.
 *
 * For a service a customer just picked, suggest up to 2 related
 * services from the same verified store list, so the AI can offer
 * a natural add-on ("people who buy TikTok Likes also add TikTok
 * Views"). A combo is a different service that shares the most
 * name tokens with the chosen one — same platform and same
 * quantity first (TikTok 1000 Likes → TikTok 1000 Views, TikTok
 * 1000 Followers) — plus the known cross-category tool pairing
 * CapCut ↔ Canva. Returns [] when nothing is related.
 */
import type { StorePriceEntry } from '../store-prices'
import { baseServiceName } from '../store-prices'

export interface RelatedCombo {
  entry: StorePriceEntry
  /** Cheapest verified tier — the price the AI quotes. */
  lowestPriceRs: number
}

/** Cross-category pairings (software tools that go together). */
const RELATED_CATEGORIES: Record<string, string[]> = {
  CapCut: ['Canva'],
  Canva: ['CapCut'],
}

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter(Boolean),
  )
}

/**
 * Up to 2 related services for `entry`, best match first, each
 * with its lowest verified price.
 */
export function relatedCombos(
  entry: StorePriceEntry,
  entries: StorePriceEntry[],
): RelatedCombo[] {
  const entryTokens = tokenize(entry.name)
  const scored: { entry: StorePriceEntry; score: number }[] = []

  for (const other of entries) {
    // Same service, different tier (e.g. the plain TikTok 1000 Likes
    // vs its Lifetime Guarantee variant) is not a "related service"
    // to suggest alongside it — compare base names, not labels.
    if (
      baseServiceName(other.name) === baseServiceName(entry.name) &&
      other.category === entry.category
    ) {
      continue
    }
    const otherTokens = tokenize(other.name)
    let shared = 0
    for (const token of entryTokens) {
      if (otherTokens.has(token)) shared += 1
    }
    const sameCategory = other.category === entry.category
    const crossPaired =
      (RELATED_CATEGORIES[entry.category] ?? []).includes(other.category)
    // Same-category services need at least one shared name token
    // (e.g. the "1000" quantity); a cross-category pairing stands
    // on its own. Anything else is unrelated. A known cross-
    // category pairing (CapCut ↔ Canva) scores above a
    // same-category match with few shared tokens, so the paired
    // tool is actually suggested instead of a third same-platform
    // variant.
    if (sameCategory && shared < 1) continue
    if (!sameCategory && !crossPaired) continue
    const score = shared * 10 + (sameCategory ? 5 : crossPaired ? 15 : 0)
    scored.push({ entry: other, score })
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      Math.min(...a.entry.prices) - Math.min(...b.entry.prices) ||
      a.entry.name.localeCompare(b.entry.name),
  )

  return scored.slice(0, 2).map(({ entry: related }) => ({
    entry: related,
    lowestPriceRs: Math.min(...related.prices),
  }))
}
