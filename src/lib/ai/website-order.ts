/**
 * Website-order detection (WEBSITE ORDER AI CATCH AND REPLY).
 *
 * Pure module: parses the prefilled order text the store's Order button
 * opens in WhatsApp (see `~/workspace/ah-vision-single-page/index.html`,
 * the `data-order` handler):
 *
 *   NEW ORDER – AH VISION
 *   ----------------------
 *   Service: TikTok USA Real 1k Likes
 *   Guarantee: Lifetime Guaranteed
 *   Quantity: 1k (1 × 1k)
 *   Rate: PKR 950 / 1k
 *   Total: PKR 950
 *   ----------------------
 *   Please confirm my order. Thank you!
 *
 * Two quantity shapes exist: per-1k services (`Quantity: Nk (N × 1k)` +
 * `Rate: PKR X / 1k`) and flat services (`Quantity: N` +
 * `Price: PKR X each`). Numbers are `toLocaleString('en-US')` formatted,
 * so thousands carry commas (e.g. `PKR 1,959`).
 *
 * `parseWebsiteOrder` returns `null` for anything that is not a website
 * order — ordinary chat, payment-confirmation messages, and malformed
 * order text alike — and never throws.
 *
 * NOTE on totals: `totalRs` is the parsed `Total:` line, echoed exactly.
 * If `rateRs * quantity` disagrees with it (e.g. a customer edited the
 * prefilled text), the parsed Total is kept as-is and the mismatch is
 * left for the reply/dispatcher to surface — the reply echoes Total,
 * it never recomputes-and-replaces it.
 */

export interface WebsiteOrder {
  service: string;
  guarantee: 'Lifetime Guaranteed' | 'No Guarantee';
  quantity: number;
  unit: '1k' | 'each';
  rateRs: number;
  totalRs: number;
  rawQuantityLabel: string;
}

const HEADER_RE = /^NEW ORDER\s*[–-]\s*AH VISION\s*$/i;
const SEPARATOR_RE = /^-{3,}\s*$/;
const SERVICE_RE = /^Service:\s*(.+?)\s*$/;
const GUARANTEE_RE = /^Guarantee:\s*(Lifetime Guaranteed|No Guarantee)\s*$/i;
const QUANTITY_PER_1K_RE =
  /^Quantity:\s*(\d+)\s*k\s*\(\s*(\d+)\s*[×x]\s*1k\s*\)\s*$/i;
const QUANTITY_FLAT_RE = /^Quantity:\s*(\d+)\s*$/;
const RATE_RE = /^Rate:\s*PKR\s*([\d,]+(?:\.\d+)?)\s*\/\s*1k\s*$/i;
const PRICE_RE = /^Price:\s*PKR\s*([\d,]+(?:\.\d+)?)\s*each\s*$/i;
const TOTAL_RE = /^Total:\s*PKR\s*([\d,]+(?:\.\d+)?)\s*$/;
const CONFIRM_RE = /^Please confirm my order\.\s*Thank you!\s*$/i;

/** Parse a locale-formatted number (`1,959`, `950`, `1,234.50`) or null. */
function parseMoney(raw: string): number | null {
  const cleaned = raw.replace(/,/g, '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

export function parseWebsiteOrder(text: string): WebsiteOrder | null {
  if (typeof text !== 'string' || text.length === 0) return null;

  // Tolerate CRLF, leading/trailing blank lines and irregular whitespace.
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  // The store always emits exactly nine non-blank lines in this order.
  // Anything else — extra lines, missing lines, reordered lines — is
  // not a website order, so an ordinary message that merely mentions
  // "new order" can never match.
  if (lines.length !== 9) return null;
  if (!HEADER_RE.test(lines[0])) return null;
  if (!SEPARATOR_RE.test(lines[1])) return null;
  if (!SEPARATOR_RE.test(lines[7])) return null;
  if (!CONFIRM_RE.test(lines[8])) return null;

  const serviceMatch = SERVICE_RE.exec(lines[2]);
  if (!serviceMatch) return null;
  const service = serviceMatch[1].trim();
  if (service.length === 0) return null;

  const guaranteeMatch = GUARANTEE_RE.exec(lines[3]);
  if (!guaranteeMatch) return null;
  const guarantee =
    guaranteeMatch[1].toLowerCase() === 'lifetime guaranteed'
      ? ('Lifetime Guaranteed' as const)
      : ('No Guarantee' as const);

  const quantityMatch = QUANTITY_PER_1K_RE.exec(lines[4]);
  const flatQuantityMatch = quantityMatch
    ? null
    : QUANTITY_FLAT_RE.exec(lines[4]);
  if (!quantityMatch && !flatQuantityMatch) return null;

  // Per-1k shape pairs with a Rate: line, flat shape with a Price: line.
  // rawQuantityLabel keeps the quantity text exactly as sent (the store
  // emits "x", a customer paste may carry "×").
  const rawQuantityLabel = lines[4].slice('Quantity:'.length).trim();
  let quantity: number;
  let unit: '1k' | 'each';
  let rateRs: number | null;
  if (quantityMatch) {
    const outer = Number(quantityMatch[1]);
    const inner = Number(quantityMatch[2]);
    // The "(N × 1k)" count must agree with the leading "Nk" count.
    if (outer !== inner || outer < 1) return null;
    quantity = outer;
    unit = '1k';
    const rateMatch = RATE_RE.exec(lines[5]);
    if (!rateMatch) return null;
    rateRs = parseMoney(rateMatch[1]);
  } else {
    quantity = Number(flatQuantityMatch![1]);
    if (quantity < 1) return null;
    unit = 'each';
    const priceMatch = PRICE_RE.exec(lines[5]);
    if (!priceMatch) return null;
    rateRs = parseMoney(priceMatch[1]);
  }
  if (rateRs === null || rateRs <= 0) return null;

  const totalMatch = TOTAL_RE.exec(lines[6]);
  if (!totalMatch) return null;
  const totalRs = parseMoney(totalMatch[1]);
  if (totalRs === null || totalRs <= 0) return null;

  // totalRs is echoed exactly as parsed, even if rateRs * quantity
  // disagrees with it — never recompute-and-replace.
  return {
    service,
    guarantee,
    quantity,
    unit,
    rateRs,
    totalRs,
    rawQuantityLabel,
  };
}
