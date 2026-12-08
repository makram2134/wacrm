/**
 * Interactive catalog search (Phase 3, feature 9) — pure matching of a
 * customer's free text against the verified store price list.
 *
 * Confidence threshold (deliberately high — the menu handler only
 * consumes a message on a confident match, so greetings and normal
 * chat must never match):
 *   - at least 2 query tokens hit the service name, AND
 *   - at least half of the service name's tokens are hit.
 * A single stray token ("tiktok" alone, "netflix premium") never
 * matches; a natural question ("TikTok 1000 Likes ki price kya hai?")
 * does, because its filler words don't hurt the count. The bar is the
 * same one `lookupStorePrice` in `../store-prices` already treats as
 * confident, so the two paths agree on what "a service" means.
 *
 * Ranking: score = matched tokens + name-token coverage + 1 when the
 * whole query is a substring of the service name. Ties break toward
 * the shorter service name. At most 5 matches are returned.
 */
import type { StorePriceEntry } from '../store-prices'

export interface CatalogMatch {
  entry: StorePriceEntry
  /** matched tokens + coverage (0–1) + substring bonus (0 or 1). */
  score: number
  matchedTokens: string[]
}

export const CATALOG_SEARCH_MAX_RESULTS = 5
/** Minimum shared tokens between query and service name. */
export const CATALOG_SEARCH_MIN_MATCHED_TOKENS = 2
/** Minimum fraction of the service name's tokens that must hit. */
export const CATALOG_SEARCH_MIN_COVERAGE = 0.5

const SCALE_WORDS: Record<string, string> = {
  '1k': '1000',
  '10k': '10000',
  '4k': '4000',
}

/**
 * Duration / quantity words that never identify a product on their
 * own ("1", "month", "year"). Without this, "spotify premium 1
 * month" would confidently match "Canva Pro (1 Month)" on the two
 * meaningless tokens "1" + "month" — a false positive that would
 * hijack an unrelated question. They are dropped from BOTH sides, so
 * "canva pro 1 year" still matches the Canva entries (and lists both
 * tiers, since the duration no longer distinguishes them).
 */
const GENERIC_TOKENS = new Set([
  '1',
  'month',
  'months',
  'year',
  'years',
  'yearly',
  'monthly',
  'day',
  'days',
  'week',
  'weeks',
])

/** Lowercase, strip punctuation, expand scale words ("1k" → "1000"),
 *  drop generic duration/quantity tokens. */
export function tokenizeCatalogQuery(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => SCALE_WORDS[t] ?? t)
    .filter((t) => !GENERIC_TOKENS.has(t))
}

function nameTokens(entry: StorePriceEntry): Set<string> {
  return new Set(tokenizeCatalogQuery(`${entry.category} ${entry.name}`))
}

/**
 * Ranked confident matches for `query`, best first, at most
 * `CATALOG_SEARCH_MAX_RESULTS`. Returns [] when nothing is confident —
 * callers must treat that as "no service mentioned", never guess.
 */
export function matchServices(
  query: string,
  services: StorePriceEntry[],
): CatalogMatch[] {
  const queryTokens = [...new Set(tokenizeCatalogQuery(query))]
  if (queryTokens.length === 0) return []
  const queryJoined = queryTokens.join(' ')

  const scored: CatalogMatch[] = []
  for (const entry of services) {
    const tokens = nameTokens(entry)
    const matchedTokens = queryTokens.filter((t) => tokens.has(t))
    const matched = matchedTokens.length
    if (matched < CATALOG_SEARCH_MIN_MATCHED_TOKENS) continue
    const coverage = matched / tokens.size
    if (coverage < CATALOG_SEARCH_MIN_COVERAGE) continue
    const nameJoined = [...tokens].join(' ')
    const substringBonus = nameJoined.includes(queryJoined) ? 1 : 0
    scored.push({
      entry,
      score: matched + coverage + substringBonus,
      matchedTokens,
    })
  }

  scored.sort(
    (a, b) =>
      b.score - a.score || a.entry.name.length - b.entry.name.length,
  )
  return scored.slice(0, CATALOG_SEARCH_MAX_RESULTS)
}
