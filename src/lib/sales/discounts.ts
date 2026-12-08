/**
 * Discount math (AI Sales Engine, Phase 1) — pure functions.
 *
 * Money is Rs, rounded to 2 decimals. A discounted total never
 * goes below 0. Percent discounts are applied in a fixed order —
 * promo, then loyalty, then referral, then negotiated — each one
 * on the amount remaining after the previous discount, so stacked
 * discounts can never exceed the subtotal.
 */

export type PromoDiscount =
  | { type: 'percent'; value: number }
  | { type: 'flat'; value: number }

export interface DiscountInput {
  subtotal: number
  promo?: PromoDiscount | null
  /** Percent off for a returning customer (from sales_settings). */
  loyaltyPct?: number | null
  /** Percent off for a referred customer (from sales_settings). */
  referralPct?: number | null
  /** Percent the agent negotiated (capped by sales_settings). */
  negotiatedPct?: number | null
}

export interface DiscountedTotal {
  /** Amount due after all discounts. Never below 0. */
  totalRs: number
  /** Total discount in Rs. */
  discountRs: number
  /** One human-readable line per discount actually applied. */
  reasons: string[]
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function clampPct(pct: number): number {
  if (!Number.isFinite(pct)) return 0
  return Math.min(100, Math.max(0, pct))
}

/** `total` less a percent discount (percent clamped to 0–100). */
export function applyPercentDiscount(total: number, pct: number): number {
  return round2(Math.max(0, total - total * (clampPct(pct) / 100)))
}

/** `total` less a flat Rs discount, floored at 0. */
export function applyFlatDiscount(total: number, flat: number): number {
  if (!Number.isFinite(flat) || flat <= 0) return round2(Math.max(0, total))
  return round2(Math.max(0, total - flat))
}

/**
 * Apply the promo first, then loyalty / referral / negotiated
 * percents in that order, each on the remaining amount. Returns
 * the amount due, the total discount and one reason per discount.
 */
export function computeDiscountedTotal(input: DiscountInput): DiscountedTotal {
  const subtotal = Number.isFinite(input.subtotal)
    ? Math.max(0, round2(input.subtotal))
    : 0
  let remaining = subtotal
  const reasons: string[] = []

  const applyPct = (pct: number, label: string): void => {
    const clamped = clampPct(pct)
    if (clamped <= 0 || remaining <= 0) return
    const cut = round2((remaining * clamped) / 100)
    if (cut <= 0) return
    remaining = round2(remaining - cut)
    reasons.push(`${label} ${clamped}%: -Rs ${cut}`)
  }

  if (input.promo) {
    if (input.promo.type === 'percent') {
      const before = remaining
      remaining = applyPercentDiscount(remaining, input.promo.value)
      const cut = round2(before - remaining)
      if (cut > 0) {
        reasons.push(`Promo ${clampPct(input.promo.value)}%: -Rs ${cut}`)
      }
    } else {
      const before = remaining
      remaining = applyFlatDiscount(remaining, input.promo.value)
      const cut = round2(before - remaining)
      if (cut > 0) reasons.push(`Promo flat: -Rs ${cut}`)
    }
  }

  if (input.loyaltyPct != null) applyPct(input.loyaltyPct, 'Loyalty')
  if (input.referralPct != null) applyPct(input.referralPct, 'Referral')
  if (input.negotiatedPct != null) applyPct(input.negotiatedPct, 'Negotiated')

  const totalRs = round2(Math.max(0, remaining))
  return { totalRs, discountRs: round2(subtotal - totalRs), reasons }
}
