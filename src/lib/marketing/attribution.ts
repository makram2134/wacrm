/**
 * Ad attribution (Phase 3, feature 14) — capture half.
 *
 * A message arriving from a click-to-WhatsApp ad carries a `referral`
 * object (source_id / source_type / ctwa_clid). This module parses it
 * and groups order rows by ad source for the dashboard. It does NOT
 * do ROAS — that needs the Meta Marketing API + a connected ad
 * account; these are only the inbound half of that picture.
 *
 * The webhook stores the parsed referral on the conversation row
 * (migration 076's ad_source_id / ad_source_type / ad_ctwa_clid
 * columns) the first time only. Code reading those columns must
 * tolerate them missing (migration not yet applied) — see the
 * webhook's best-effort try/catch around the update.
 */

export interface AdReferral {
  /** referral.source_id — the ad/page object that sent the customer. */
  sourceId: string
  /** referral.source_type, e.g. "ad". Null when Meta omits it. */
  sourceType: string | null
  /** referral.ctwa_clid click id. Null when Meta omits it. */
  ctwaClid: string | null
}

export interface ReferralPayload {
  source_url?: string | null
  source_id?: string | null
  source_type?: string | null
  headline?: string | null
  body?: string | null
  ctwa_clid?: string | null
}

/**
 * Parse Meta's `referral` object off an inbound webhook message.
 * Returns null when there is no referral, or when it carries no
 * usable source_id (an empty referral is not attribution).
 */
export function parseReferral(
  message: { referral?: ReferralPayload | null } | null | undefined,
): AdReferral | null {
  const referral = message?.referral
  if (!referral) return null
  const sourceId = referral.source_id?.trim()
  if (!sourceId) return null
  return {
    sourceId,
    sourceType: referral.source_type?.trim() || null,
    ctwaClid: referral.ctwa_clid?.trim() || null,
  }
}

// --- Dashboard grouping (pure) ------------------------------------

export interface AttributionRow {
  /** conversations.ad_source_id; null = arrived without an ad. */
  ad_source_id: string | null
  contact_id: string
  /** One row = one order; null total counts as Rs 0. */
  total_rs: number | null
}

export interface AttributionGroup {
  adSourceId: string | null
  /** Distinct contacts who arrived via this source. */
  customers: number
  /** Orders from those contacts. */
  orders: number
  /** Sum of order totals (Rs). */
  revenue: number
}

/**
 * Group order rows by ad source. Rows with no ad source land in the
 * `adSourceId: null` group (organic / direct). Groups come back
 * sorted by revenue, highest first.
 */
export function groupAttribution(rows: AttributionRow[]): AttributionGroup[] {
  const bySource = new Map<string | null, AttributionGroup & { contactIds: Set<string> }>()
  for (const row of rows) {
    const key = row.ad_source_id ?? null
    let group = bySource.get(key)
    if (!group) {
      group = {
        adSourceId: key,
        customers: 0,
        orders: 0,
        revenue: 0,
        contactIds: new Set<string>(),
      }
      bySource.set(key, group)
    }
    group.contactIds.add(row.contact_id)
    group.orders += 1
    group.revenue += row.total_rs ?? 0
  }
  return [...bySource.values()]
    .map(({ contactIds, ...group }) => ({
      ...group,
      customers: contactIds.size,
    }))
    .sort((a, b) => b.revenue - a.revenue)
}
