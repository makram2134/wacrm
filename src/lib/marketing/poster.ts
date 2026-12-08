/**
 * AI offer poster (Phase 3, feature 5) — branded SVG templates.
 *
 * HONEST LIMIT: no AI image model is available in this environment,
 * so these posters are NOT AI art. They are static branded SVG
 * templates (1080x1080, AH Vision green #00A884 / white, no external
 * assets) filled with the agent's own headline/subline/price/phone.
 * Every input is XML-escaped before it touches the markup.
 */

export const POSTER_SIZE = 1080
export const POSTER_BRAND_GREEN = '#00A884'
export const POSTER_BRAND_DARK = '#075E54'

export interface OfferPosterInput {
  headline: string
  subline?: string
  priceText?: string
  phone?: string
}

/** Escape text for safe inclusion in XML/SVG markup. */
export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** Word-wrap a string into lines of at most `maxChars` characters. */
export function wrapText(value: string, maxChars: number): string[] {
  const words = value.split(/\s+/).filter(Boolean)
  const lines: string[] = []
  let current = ''
  for (const word of words) {
    if (!current) {
      current = word
      continue
    }
    if (current.length + 1 + word.length <= maxChars) {
      current += ' ' + word
    } else {
      lines.push(current)
      current = word
    }
  }
  if (current) lines.push(current)
  return lines
}

/** File name for the poster download, slugified from the headline. */
export function posterDownloadName(headline: string): string {
  const slug = headline
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return `ah-vision-offer-${slug || 'poster'}.svg`
}

/**
 * Build the 1080x1080 branded SVG. Layout: green header band with
 * the AH VISION wordmark, a large centred headline, an optional
 * subline, an optional price badge, and the phone number in the
 * footer. Pure string building — no image model, no network.
 */
export function buildOfferPosterSvg(input: OfferPosterInput): string {
  const headline = input.headline.trim()
  const subline = input.subline?.trim() ?? ''
  const priceText = input.priceText?.trim() ?? ''
  const phone = input.phone?.trim() ?? ''

  const headlineLines = wrapText(headline, 20).slice(0, 4)
  const sublineLines = subline ? wrapText(subline, 42).slice(0, 3) : []

  const headlineY = 470
  const headlineTspans = headlineLines
    .map(
      (line, i) =>
        `<tspan x="540" dy="${i === 0 ? 0 : 105}">${escapeXml(line)}</tspan>`,
    )
    .join('')

  const sublineY = headlineY + headlineLines.length * 105 + 30
  const sublineTspans = sublineLines
    .map(
      (line, i) =>
        `<tspan x="540" dy="${i === 0 ? 0 : 52}">${escapeXml(line)}</tspan>`,
    )
    .join('')

  const priceBadge = priceText
    ? `<g>
      <rect x="290" y="760" width="500" height="96" rx="48" fill="${POSTER_BRAND_GREEN}"/>
      <text x="540" y="824" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="52" font-weight="bold" fill="#FFFFFF">${escapeXml(priceText)}</text>
    </g>`
    : ''

  const phoneLine = phone
    ? `<text x="540" y="970" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="40" font-weight="bold" fill="${POSTER_BRAND_DARK}">${escapeXml(phone)}</text>`
    : `<text x="540" y="970" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="36" fill="#667781">AH Vision</text>`

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${POSTER_SIZE}" height="${POSTER_SIZE}" viewBox="0 0 ${POSTER_SIZE} ${POSTER_SIZE}">` +
    `<rect width="1080" height="1080" fill="#FFFFFF"/>` +
    `<rect width="1080" height="240" fill="${POSTER_BRAND_GREEN}"/>` +
    `<circle cx="540" cy="120" r="62" fill="#FFFFFF"/>` +
    `<text x="540" y="140" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="64" font-weight="bold" fill="${POSTER_BRAND_GREEN}">AH</text>` +
    `<text x="540" y="205" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="34" font-weight="bold" letter-spacing="6" fill="#FFFFFF">AH VISION</text>` +
    `<text x="540" y="${headlineY}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="88" font-weight="bold" fill="#111B21">${headlineTspans}</text>` +
    (sublineLines.length > 0
      ? `<text x="540" y="${sublineY}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="40" fill="#667781">${sublineTspans}</text>`
      : '') +
    priceBadge +
    `<rect x="0" y="920" width="1080" height="4" fill="${POSTER_BRAND_GREEN}"/>` +
    phoneLine +
    `</svg>`
  )
}
