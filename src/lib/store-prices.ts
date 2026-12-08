/**
 * Verified store prices for the AI reply path.
 *
 * Source of truth: the AH Vision store's seed data,
 * https://ah-vision-store.vercel.app/data/seed-services.json
 * (shape: `{ services: [{ category, name, price, ... }] }`, prices in Rs).
 *
 * The live list is fetched server-side and cached for an hour; when the
 * fetch fails (store down, no network) we fall back to a small baked-in
 * list of prices the owner verified on 2026-12-08 — the bot keeps
 * answering with real prices instead of inventing any. The AI is only
 * ever handed prices from one of these two sources (see
 * `buildPriceListPromptSection`); anything not in the list must be
 * referred to the pricing page, never guessed.
 */

export interface StorePriceEntry {
  category: string
  /** Service name with marketing suffixes (after " | ") stripped. */
  name: string
  /** Distinct prices for this service, ascending (some services have
   *  several tiers, e.g. TikTok 1K Followers at Rs 459 / 589 / 659). */
  prices: number[]
}

export const STORE_PRICES_URL =
  'https://ah-vision-store.vercel.app/data/seed-services.json'
export const PRICING_PAGE_URL =
  'https://ah-vision-store.vercel.app/pricing.html'

/** Server-side cache TTL — the store's prices change rarely. */
export const STORE_PRICES_TTL_MS = 60 * 60 * 1000

/**
 * FALLBACK prices — verified by the owner on 2026-12-08 against the
 * live seed file. Used ONLY when the live fetch fails; keep this in
 * sync with the store when a price changes. Never invent a price here.
 */
export const FALLBACK_PRICES: StorePriceEntry[] = [
  { category: 'TikTok', name: 'TikTok 1000 Views', prices: [50] },
  { category: 'TikTok', name: 'TikTok 10000 Views', prices: [500] },
  { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [150] },
  { category: 'TikTok', name: 'TikTok 1000 Followers', prices: [459, 589, 659] },
  { category: 'Instagram', name: 'Instagram 1000 Followers', prices: [919] },
  { category: 'Instagram', name: 'Instagram 1000 Likes', prices: [789] },
  { category: 'Instagram', name: 'Instagram 1000 Views', prices: [39] },
  { category: 'Facebook', name: 'Facebook 1000 Followers Page', prices: [3259] },
  { category: 'YouTube', name: 'YouTube 1000 Subscribers', prices: [1959] },
  { category: 'YouTube', name: 'YouTube 1000 Likes', prices: [529] },
  { category: 'YouTube', name: 'YouTube 4000 Watch Time', prices: [7809] },
  { category: 'CapCut', name: 'CapCut Pro PC (Lifetime, No Update)', prices: [6700] },
  { category: 'CapCut', name: 'CapCut Pro Android (Monthly)', prices: [1500] },
  { category: 'CapCut', name: 'CapCut Pro Android (Yearly)', prices: [4500] },
  { category: 'Canva', name: 'Canva Pro (1 Month)', prices: [299] },
  { category: 'Canva', name: 'Canva Pro (1 Year)', prices: [1500] },
]

/** Strip the marketing suffix (" | Cheapest in All The World") etc. */
function cleanName(raw: string): string {
  return raw.split('|')[0].trim().replace(/\s+/g, ' ')
}

/**
 * Parse the seed-services.json shape into deduped entries. Entries
 * sharing a category + cleaned name collapse into one entry with all
 * their distinct prices (the store lists the same service at several
 * tiers). Malformed rows are skipped, never thrown on.
 */
export function parseStorePrices(data: unknown): StorePriceEntry[] {
  if (!data || typeof data !== 'object') return []
  const services = (data as { services?: unknown }).services
  if (!Array.isArray(services)) return []

  const byKey = new Map<string, StorePriceEntry>()
  for (const row of services) {
    if (!row || typeof row !== 'object') continue
    const { category, name, price } = row as {
      category?: unknown
      name?: unknown
      price?: unknown
    }
    if (typeof category !== 'string' || typeof name !== 'string') continue
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) continue
    const clean = cleanName(name)
    if (!clean) continue
    const key = `${category.trim()}::${clean}`
    const existing = byKey.get(key)
    if (existing) {
      if (!existing.prices.includes(price)) {
        existing.prices.push(price)
        existing.prices.sort((a, b) => a - b)
      }
    } else {
      byKey.set(key, { category: category.trim(), name: clean, prices: [price] })
    }
  }
  return [...byKey.values()]
}

let cached: { entries: StorePriceEntry[]; fetchedAt: number } | null = null

/** Test hook — clears the server-side cache. */
export function resetStorePriceCache(): void {
  cached = null
}

/**
 * The current price list: live from the store when fresh (cached for
 * `STORE_PRICES_TTL_MS`), otherwise the baked-in verified fallback.
 * Never throws — a failed fetch just means the fallback list.
 */
export async function getStorePrices(
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<StorePriceEntry[]> {
  if (cached && now - cached.fetchedAt < STORE_PRICES_TTL_MS) {
    return cached.entries
  }
  try {
    const res = await fetchImpl(STORE_PRICES_URL, {
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) throw new Error(`store prices fetch failed: HTTP ${res.status}`)
    const parsed = parseStorePrices(await res.json())
    if (parsed.length === 0) throw new Error('store prices payload had no usable services')
    cached = { entries: parsed, fetchedAt: now }
    return parsed
  } catch (err) {
    console.warn(
      '[store-prices] live price list unavailable, using verified fallback:',
      err,
    )
    return FALLBACK_PRICES
  }
}

/**
 * Compact one-line-per-category list, suitable for a system prompt.
 * Example: `TikTok: 1000 Views — Rs 50; 1000 Likes — Rs 150`.
 */
export function formatPriceList(entries: StorePriceEntry[]): string {
  const byCategory = new Map<string, StorePriceEntry[]>()
  for (const entry of entries) {
    const list = byCategory.get(entry.category) ?? []
    list.push(entry)
    byCategory.set(entry.category, list)
  }
  return [...byCategory.entries()]
    .map(([category, list]) =>
      `${category}: ${list
        .map(
          (e) =>
            `${e.name.replace(new RegExp(`^${category}\\s+`, 'i'), '')} — Rs ${e.prices.join(' / Rs ')}`,
        )
        .join('; ')}`,
    )
    .join('\n')
}

/**
 * The prompt section handed to the model: the verified list plus the
 * hard rule — quote ONLY these prices; anything not listed goes to the
 * pricing page, never a guessed number.
 */
export function buildPriceListPromptSection(entries: StorePriceEntry[]): string {
  return (
    'Verified store prices (Rs, Pakistani rupees) — this is the ONLY price list you may quote from:\n' +
    formatPriceList(entries) +
    `\nQuote ONLY prices from this list. If a service or a price is not in the list, do NOT guess or invent a price — ` +
    `tell the customer to check the full price list at ${PRICING_PAGE_URL} instead.`
  )
}

// --- Lookup helper -------------------------------------------------

const SCALE_WORDS: Record<string, string> = { '1k': '1000', '10k': '10000', '4k': '4000' }

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => SCALE_WORDS[t] ?? t)
}

/**
 * Find the service matching a customer's words, e.g. "TikTok 1K Likes"
 * → the TikTok 1000 Likes entry. Returns null when nothing matches
 * confidently — callers must treat that as "unknown service", never
 * invent a price for it. A match needs at least 2 shared tokens and
 * at least half of the service name's tokens to hit, so filler words
 * in a natural question ("ki price kya hai?") don't hurt, while
 * "Netflix premium" (1 stray token) does not accidentally match a
 * real service.
 */
export function lookupStorePrice(
  entries: StorePriceEntry[],
  query: string,
): StorePriceEntry | null {
  const queryTokens = [...new Set(tokenize(query))]
  if (queryTokens.length === 0) return null
  let best: StorePriceEntry | null = null
  let bestMatched = 0
  let bestCoverage = 0
  for (const entry of entries) {
    const nameTokens = new Set(tokenize(`${entry.category} ${entry.name}`))
    const matched = queryTokens.filter((t) => nameTokens.has(t)).length
    const coverage = matched / nameTokens.size
    if (matched < 2 || coverage < 0.5) continue
    if (
      matched > bestMatched ||
      (matched === bestMatched && coverage > bestCoverage) ||
      (matched === bestMatched &&
        coverage === bestCoverage &&
        (!best || entry.name.length < best.name.length))
    ) {
      best = entry
      bestMatched = matched
      bestCoverage = coverage
    }
  }
  return best
}
