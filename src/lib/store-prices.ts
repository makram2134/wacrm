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
  /** Distinct prices for this service, ascending (a service listed
   *  at several tiers in the seed collapses to one entry carrying
   *  all of them). */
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
 *
 * 2026-12-09 additions (Worker B, outage investigation): the live
 * seed URL now 404s (the store was replaced by a single uploaded
 * HTML file), so this fallback IS the effective price list until the
 * store publishes a price feed again. Three rows added, verified
 * against the live store file itself
 * (https://ah-vision-store.vercel.app/, fetched 2026-12-09, service
 * array `S`: `t` = title, `g` = lifetime guarantee, `pr` = PKR/1k).
 *
 * 2026-12-09 ~13:42 PKT correction (user's own words, supersedes
 * the Worker B reading of that store file): TikTok 1000 Likes ARE
 * Rs 950 — the Rs 150 in the store file got there by mistake. So
 * BOTH the plain 'TikTok 1000 Likes' row and the
 * 'TikTok 1000 Likes (Lifetime Guarantee)' row are Rs 950. The
 * AI's 12:29 PKT quote — "Guarantee wale 1,000 Likes Rs 950" — was
 * CORRECT, and so was its Rs 142,500 for 150k likes (150 x 950).
 * 'USA Real 1k Likes (Lifetime Guarantee)' stays Rs 950 as its own
 * separate service — do NOT collapse the tiers; USA Real and plain
 * TikTok 1000 Likes are different services that happen to share a
 * price. 'TikTok 1000 Views' stays Rs 50 (as of Dec 9 — superseded
 * by the 2026-12-11 update below).
 *
 * Going-forward only: the Dental Clinic receipt (Rs 150 for TikTok
 * 1000 Likes, 2026-12-08) is a REAL historical transaction — the
 * customer actually paid Rs 150 then — and is untouched by this
 * change. Nothing here rewrites history; it corrects the price the
 * AI quotes from now on.
 *
 * 2026-12-11 price update (owner-approved, supersedes the prices
 * above where they differ; the Dec-9 notes stay as history):
 * per 1,000 unless noted — TikTok Likes Rs 950 (unchanged,
 * including the Lifetime Guarantee and USA Real tiers), Followers
 * Rs 2,499 (tiers collapsed to one price), Views Rs 60, Comments
 * Rs 1,699, Shares Rs 250, Saves Rs 350; Instagram Followers
 * Rs 1,499, Views Rs 70, Likes Rs 499; YouTube Subscribers
 * Rs 3,918, Likes Rs 1,058, 4000 Watch Time Rs 15,618; Facebook
 * Page Followers Rs 6,518; CapCut PC Lifetime Rs 13,400, Android
 * Monthly Rs 3,000, Android Yearly Rs 9,000; Canva 1 Month
 * Rs 598, 1 Year Rs 3,000. YouTube Views, Facebook Likes and
 * Facebook Views have NO verified price — deliberately absent
 * here; never invent one. 'TikTok 1000 Likes Low Quality' (Rs 150)
 * is likewise not added to this list. The new TikTok
 * Comments/Shares/Saves rows sit AFTER the Instagram block on
 * purpose: the inbound menu takes slice(0, 8) of this list, and
 * grouping them with the other TikTok rows would make that menu
 * all-TikTok; formatPriceList still renders them under TikTok.
 */
export const FALLBACK_PRICES: StorePriceEntry[] = [
  { category: 'TikTok', name: 'TikTok 1000 Views', prices: [60] },
  // 2026-12-11: Rs 600 is DERIVED, not separately owner-quoted —
  // arithmetic 10 x the approved Rs 60 per 1,000 Views. Flagged
  // here so nobody mistakes it for a directly verified price.
  { category: 'TikTok', name: 'TikTok 10000 Views', prices: [600] },
  { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [950] },
  {
    category: 'TikTok',
    name: 'TikTok 1000 Likes (Lifetime Guarantee)',
    prices: [950],
  },
  { category: 'TikTok', name: 'USA Real 1k Likes (Lifetime Guarantee)', prices: [950] },
  { category: 'TikTok', name: 'TikTok 1000 Followers', prices: [2499] },
  { category: 'Instagram', name: 'Instagram 1000 Followers', prices: [1499] },
  { category: 'Instagram', name: 'Instagram 1000 Likes', prices: [499] },
  { category: 'Instagram', name: 'Instagram 1000 Views', prices: [70] },
  // After the Instagram block on purpose (see the 2026-12-11 note
  // above) — formatPriceList still groups these under TikTok.
  { category: 'TikTok', name: 'TikTok 1000 Comments', prices: [1699] },
  { category: 'TikTok', name: 'TikTok 1000 Shares', prices: [250] },
  { category: 'TikTok', name: 'TikTok 1000 Saves', prices: [350] },
  { category: 'Facebook', name: 'Facebook 1000 Followers Page', prices: [6518] },
  { category: 'YouTube', name: 'YouTube 1000 Subscribers', prices: [3918] },
  { category: 'YouTube', name: 'YouTube 1000 Likes', prices: [1058] },
  { category: 'YouTube', name: 'YouTube 4000 Watch Time', prices: [15618] },
  { category: 'CapCut', name: 'CapCut Pro PC (Lifetime, No Update)', prices: [13400] },
  { category: 'CapCut', name: 'CapCut Pro Android (Monthly)', prices: [3000] },
  { category: 'CapCut', name: 'CapCut Pro Android (Yearly)', prices: [9000] },
  { category: 'Canva', name: 'Canva Pro (1 Month)', prices: [598] },
  { category: 'Canva', name: 'Canva Pro (1 Year)', prices: [3000] },
]

/** Strip the marketing suffix (" | Cheapest in All The World") etc. */
function cleanName(raw: string): string {
  return raw.split('|')[0].trim().replace(/\s+/g, ' ')
}

/**
 * Label appended to a service name when its seed row carries
 * `lifetimeWarranty: true` (see `parseStorePrices`). Kept as a
 * constant so identity comparisons (e.g. combo suggestions) can strip
 * it back off — a guarantee tier is the SAME service, not a related
 * one to suggest alongside it.
 */
export const LIFETIME_GUARANTEE_LABEL = ' (Lifetime Guarantee)'

/**
 * Base service name without the guarantee-tier label. Two entries
 * with the same base name are tiers of one service, not two
 * services — e.g. 'TikTok 1000 Likes' and
 * 'TikTok 1000 Likes (Lifetime Guarantee)'.
 */
export function baseServiceName(name: string): string {
  return name.endsWith(LIFETIME_GUARANTEE_LABEL)
    ? name.slice(0, -LIFETIME_GUARANTEE_LABEL.length)
    : name
}

/**
 * Parse the seed-services.json shape into deduped entries. Entries
 * sharing a category + cleaned name collapse into one entry with all
 * their distinct prices (the store lists the same service at several
 * tiers). Malformed rows are skipped, never thrown on.
 *
 * Guarantee tiers stay separate: a row with `lifetimeWarranty: true`
 * gets ` (Lifetime Guarantee)` appended to its name BEFORE merging,
 * so the guarantee variant never collapses into the plain entry and
 * the model can see which price belongs to the guarantee tier.
 * (2026-12-09: the AI quoted Rs 950 for "Guarantee wale 1,000
 * Likes". Worker B first called that an invention, but the user
 * corrected it himself ~13:42 PKT the same day: TikTok 1000 Likes
 * ARE Rs 950 — the Rs 150 in the store file was a mistake — so the
 * quote was correct. The guarantee-tier price is Rs 950.)
 */
export function parseStorePrices(data: unknown): StorePriceEntry[] {
  if (!data || typeof data !== 'object') return []
  const services = (data as { services?: unknown }).services
  if (!Array.isArray(services)) return []

  const byKey = new Map<string, StorePriceEntry>()
  for (const row of services) {
    if (!row || typeof row !== 'object') continue
    const { category, name, price, lifetimeWarranty } = row as {
      category?: unknown
      name?: unknown
      price?: unknown
      lifetimeWarranty?: unknown
    }
    if (typeof category !== 'string' || typeof name !== 'string') continue
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) continue
    const clean = cleanName(name)
    if (!clean) continue
    // Keep the guarantee variant visibly distinct from the plain one.
    // The label uses "Guarantee" (not "Guaranteed") so it matches the
    // customer's own word ("guarantee wale") in lookupStorePrice.
    const labelled =
      lifetimeWarranty === true
        ? `${clean}${LIFETIME_GUARANTEE_LABEL}`
        : clean
    const key = `${category.trim()}::${labelled}`
    const existing = byKey.get(key)
    if (existing) {
      if (!existing.prices.includes(price)) {
        existing.prices.push(price)
        existing.prices.sort((a, b) => a - b)
      }
    } else {
      byKey.set(key, { category: category.trim(), name: labelled, prices: [price] })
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
 * Example: `TikTok: 1000 Views — Rs 60; 1000 Likes — Rs 950`.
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
