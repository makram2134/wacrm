/**
 * Competitor price watch (Phase 3, feature 12).
 *
 * Pure helpers only — no Supabase, no network here. The API routes
 * own the DB reads/writes and the public-page fetch; this module
 * decides what a price is and how it compares with the store.
 *
 * Rules that matter:
 * - Competitor prices are OBSERVATIONS of public pages, always
 *   stored with their source URL. Nothing is ever fetched behind a
 *   login (the check route only fetches a plain public URL).
 * - Store prices are NEVER invented: comparisons use the verified
 *   store price list (`@/lib/store-prices.ts`) only. When the store
 *   has no matching service, the comparison is null — never a guess.
 */

// ---------------------------------------------------------------------------
// Price extraction
// ---------------------------------------------------------------------------

/** A Rs/PKR amount is only trusted when a service-name token is this close (chars). */
export const PRICE_PROXIMITY_MAX_CHARS = 2000

const SCALE_WORDS: Record<string, string> = {
  '1k': '1000',
  '10k': '10000',
  '4k': '4000',
}

/**
 * HEURISTIC — how `extractPriceFromHtml` finds the price for a service:
 *
 * 1. Strip `<script>` / `<style>` blocks, comments and all tags, decode
 *    the common HTML entities, and collapse whitespace to plain text.
 * 2. Tokenise the service name (lowercased, punctuation stripped,
 *    `1k` → `1000` etc.) and find every occurrence of each token in
 *    the text.
 * 3. Find every Rs/PKR-marked amount (`Rs 1,500`, `PKR 150`, `150 Rs`,
 *    `Rs 150/-`, `Rs. 150.00`). Bare numbers with no currency marker
 *    are ignored — a page is full of counts, ratings and dates that
 *    are not prices.
 * 4. Return the amount whose position is CLOSEST (in characters) to
 *    any service-name token occurrence. Ties go to the first amount
 *    in document order.
 * 5. Return null when there is no Rs/PKR amount, when no service-name
 *    token appears anywhere on the page (the price cannot be
 *    attributed to this service), or when the closest amount is
 *    farther than `PRICE_PROXIMITY_MAX_CHARS` from every token.
 *
 * The result is an observation, not a fact: the route stores it with
 * its source URL and `last_checked_at` so the agent can open the page
 * and verify it by eye.
 */
export function extractPriceFromHtml(html: string, serviceName: string): number | null {
  if (!html || !serviceName) return null

  const text = htmlToText(html)
  if (!text) return null

  const tokens = tokenizeServiceName(serviceName)
  if (tokens.length === 0) return null

  const lower = text.toLowerCase()
  const tokenPositions: number[] = []
  for (const token of tokens) {
    let from = 0
    for (;;) {
      const at = lower.indexOf(token, from)
      if (at < 0) break
      tokenPositions.push(at)
      from = at + token.length
    }
  }
  if (tokenPositions.length === 0) return null

  const amounts = findMoneyAmounts(text)
  if (amounts.length === 0) return null

  let best: { price: number; distance: number } | null = null
  for (const amount of amounts) {
    let distance = Number.POSITIVE_INFINITY
    for (const pos of tokenPositions) {
      distance = Math.min(distance, Math.abs(amount.index - pos))
    }
    if (distance > PRICE_PROXIMITY_MAX_CHARS) continue
    if (!best || distance < best.distance) {
      best = { price: amount.price, distance }
    }
  }
  return best?.price ?? null
}

/** Strip tags/entities down to plain, single-spaced text. */
export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code: string) => {
      const n = Number(code)
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' '
    })
    .replace(/\s+/g, ' ')
    .trim()
}

function tokenizeServiceName(serviceName: string): string[] {
  return serviceName
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => SCALE_WORDS[t] ?? t)
    .filter((t) => t.length >= 2)
}

const MONEY_RE =
  /(?:rs\.?|pkr|pk\s*rs\.?)\s*([\d,]+(?:\.\d{1,2})?)|([\d,]+(?:\.\d{1,2})?)\s*(?:\/\s*-)?\s*(?:rs\.?|pkr)/gi

function findMoneyAmounts(text: string): { price: number; index: number }[] {
  const out: { price: number; index: number }[] = []
  MONEY_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = MONEY_RE.exec(text)) !== null) {
    const raw = (match[1] ?? match[2] ?? '').replace(/,/g, '')
    const price = Number(raw)
    if (Number.isFinite(price) && price > 0) {
      out.push({ price, index: match.index })
    }
    // Guard against a zero-length match looping forever.
    if (match[0].length === 0) MONEY_RE.lastIndex += 1
  }
  return out
}

// ---------------------------------------------------------------------------
// Store-price comparison
// ---------------------------------------------------------------------------

export interface PriceComparison {
  /** Competitor price minus store price (negative = competitor cheaper). */
  diffRs: number
  /** Same difference as a percentage of the store price. */
  pct: number
  /** True when the competitor's observed price is below the store price. */
  competitorCheaper: boolean
}

/**
 * Compare an observed competitor price against a verified store
 * price. The comparison is always made against the store's LOWEST
 * tier for the service (callers pass that tier in) — a competitor
 * is only "cheaper" when it beats our cheapest option.
 */
export function compareWithStorePrice(
  competitorPrice: number,
  storePrice: number,
): PriceComparison {
  if (!Number.isFinite(competitorPrice) || !Number.isFinite(storePrice) || storePrice <= 0) {
    return { diffRs: 0, pct: 0, competitorCheaper: false }
  }
  const diffRs = Math.round((competitorPrice - storePrice) * 100) / 100
  const pct = Math.round(((competitorPrice - storePrice) / storePrice) * 1000) / 10
  return { diffRs, pct, competitorCheaper: competitorPrice < storePrice }
}

// ---------------------------------------------------------------------------
// Fetching a public competitor page
// ---------------------------------------------------------------------------

export const COMPETITOR_FETCH_TIMEOUT_MS = 10_000
export const COMPETITOR_USER_AGENT =
  'Mozilla/5.0 (compatible; wacrm-competitor-watch/1.0)'

export interface CompetitorCheckResult {
  /** Extracted price in Rs, or null when the page has no attributable price. */
  priceRs: number | null
  /** The URL that was actually fetched (always shown in the response). */
  sourceUrl: string
  /** Human-readable reason when no price was found. */
  note?: string
}

/**
 * Fetch a PUBLIC competitor page and extract the price for
 * `serviceName`. Only http(s) URLs are fetched, with a 10s timeout
 * and a browser User-Agent. Throws on a network/HTTP failure (the
 * route turns that into a 502 and updates nothing); returns
 * `priceRs: null` when the page loads but carries no attributable
 * price. Never fetches behind a login — there is no auth of any
 * kind on this request.
 */
export async function checkCompetitorPrice(
  url: string,
  serviceName: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CompetitorCheckResult> {
  const res = await fetchImpl(url, {
    signal: AbortSignal.timeout(COMPETITOR_FETCH_TIMEOUT_MS),
    headers: { 'User-Agent': COMPETITOR_USER_AGENT },
  })
  if (!res.ok) {
    throw new Error(`competitor page fetch failed: HTTP ${res.status}`)
  }
  const html = await res.text()
  const priceRs = extractPriceFromHtml(html, serviceName)
  return {
    priceRs,
    sourceUrl: url,
    note:
      priceRs === null
        ? 'No Rs/PKR price found near the service name on this page — open the source URL to check by eye.'
        : undefined,
  }
}

/** True when `value` is a usable public http(s) URL. */
export function isPublicHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false
  try {
    const parsed = new URL(value.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}
