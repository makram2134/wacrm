import type { SupabaseClient } from '@supabase/supabase-js'
import {
  lookupStorePrice,
  type StorePriceEntry,
} from '@/lib/store-prices'
import { relatedCombos } from '@/lib/sales/combos'
import type {
  SalesBundle,
  SalesCombo,
  SalesFaq,
  SalesObjection,
  SalesPromptSettings,
} from './sales-prompt'

// ============================================================
// Sales knowledge: the account's own sales data, loaded for the
// AI reply path (auto-reply + draft) so the model can sell, bargain
// within the owner's floor, answer objections and FAQs, and suggest
// combos — all from verified, owner-entered data.
//
// FAIL-OPEN by design: the sales tables ship with migration 074,
// but until it is applied (or on any read error) the loader returns
// empty defaults for that part instead of throwing. Auto-reply must
// never break because the sales data is unavailable; it just answers
// without the sales section, exactly as it did before this feature.
// ============================================================

export interface SalesKnowledge {
  settings: SalesPromptSettings | null
  bundles: SalesBundle[]
  objections: SalesObjection[]
  faqs: SalesFaq[]
  /**
   * Combos for the service the customer is asking about, filled in
   * by the caller (auto-reply / draft) from the verified price list
   * — there is no combos table; the loader itself leaves this [].
   */
  combos: SalesCombo[]
}

export const EMPTY_SALES_KNOWLEDGE: SalesKnowledge = {
  settings: null,
  bundles: [],
  objections: [],
  faqs: [],
  combos: [],
}

function toPct(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * One-line summary of a bundle's items for the prompt, e.g.
 * "1x TikTok 1000 Likes, 2x TikTok 1000 Views". Malformed items
 * are skipped; an empty/invalid items value summaries to ''.
 */
export function bundleItemsSummary(items: unknown): string {
  if (!Array.isArray(items)) return ''
  const parts: string[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const { service_name, quantity } = item as {
      service_name?: unknown
      quantity?: unknown
    }
    if (typeof service_name !== 'string' || !service_name.trim()) continue
    const qty =
      typeof quantity === 'number' && Number.isInteger(quantity) && quantity >= 1
        ? quantity
        : 1
    parts.push(`${qty}x ${service_name.trim()}`)
  }
  return parts.join(', ')
}

/**
 * Fill `combos` for the service the customer's latest message is
 * about, from the verified price list — there is no combos table;
 * related services are derived (see `relatedCombos` in
 * `../sales/combos`). Returns the knowledge unchanged when the
 * message matches no service or nothing is related. Pure.
 */
export function withCombosForMessage(
  knowledge: SalesKnowledge,
  entries: StorePriceEntry[],
  latestText: string | null | undefined,
): SalesKnowledge {
  if (!latestText || !latestText.trim()) return knowledge
  const matched = lookupStorePrice(entries, latestText)
  if (!matched) return knowledge
  const related = relatedCombos(matched, entries)
  if (related.length === 0) return knowledge
  return {
    ...knowledge,
    combos: [
      {
        serviceName: matched.name,
        related: related.map((r) => ({
          name: r.entry.name,
          priceRs: r.lowestPriceRs,
        })),
      },
    ],
  }
}

/**
 * Best-effort load of the account's sales knowledge. Never throws —
 * every query is individually guarded, so a missing table costs only
 * its own section.
 *
 * Expected shapes (migration 074):
 * - sales_settings: one row per account — negotiation_max_discount_pct,
 *   loyalty_discount_pct, referral_discount_pct (numbers, percent).
 * - bundles: name, bundle_price_rs, items (JSONB array of
 *   {service_name, quantity, unit_price_rs}), is_active (active only).
 * - ai_objections: trigger, reply, is_active (active only).
 * - ai_faq_entries: question, answer, is_active (active only).
 */
export async function loadSalesKnowledge(
  db: SupabaseClient,
  accountId: string,
): Promise<SalesKnowledge> {
  const result: SalesKnowledge = {
    settings: null,
    bundles: [],
    objections: [],
    faqs: [],
    combos: [],
  }

  // Settings — one row per account.
  try {
    const { data, error } = await db
      .from('sales_settings')
      .select(
        'negotiation_max_discount_pct, loyalty_discount_pct, referral_discount_pct',
      )
      .eq('account_id', accountId)
      .maybeSingle()
    if (!error && data) {
      const row = data as Record<string, unknown>
      const settings: SalesPromptSettings = {
        negotiationMaxDiscountPct: toPct(row.negotiation_max_discount_pct),
        loyaltyDiscountPct: toPct(row.loyalty_discount_pct),
        referralDiscountPct: toPct(row.referral_discount_pct),
      }
      if (
        settings.negotiationMaxDiscountPct !== null ||
        settings.loyaltyDiscountPct !== null ||
        settings.referralDiscountPct !== null
      ) {
        result.settings = settings
      }
    }
  } catch (err) {
    console.warn('[ai sales] sales_settings load failed (continuing without it):', err)
  }

  // Active bundles.
  try {
    const { data, error } = await db
      .from('bundles')
      .select('name, bundle_price_rs, items')
      .eq('account_id', accountId)
      .eq('is_active', true)
    if (!error && Array.isArray(data)) {
      result.bundles = (data as Record<string, unknown>[])
        .filter(
          (row) =>
            typeof row.name === 'string' &&
            row.name.trim() &&
            typeof row.bundle_price_rs === 'number' &&
            Number.isFinite(row.bundle_price_rs),
        )
        .map((row) => ({
          name: (row.name as string).trim(),
          priceRs: row.bundle_price_rs as number,
          itemsSummary: bundleItemsSummary(row.items),
        }))
    }
  } catch (err) {
    console.warn('[ai sales] bundles load failed (continuing without them):', err)
  }

  // Active objections.
  try {
    const { data, error } = await db
      .from('ai_objections')
      .select('trigger, reply')
      .eq('account_id', accountId)
      .eq('is_active', true)
    if (!error && Array.isArray(data)) {
      result.objections = (data as Record<string, unknown>[])
        .filter(
          (row) =>
            typeof row.trigger === 'string' &&
            row.trigger.trim() &&
            typeof row.reply === 'string' &&
            row.reply.trim(),
        )
        .map((row) => ({
          trigger: (row.trigger as string).trim(),
          reply: (row.reply as string).trim(),
        }))
    }
  } catch (err) {
    console.warn('[ai sales] objections load failed (continuing without them):', err)
  }

  // Active FAQs.
  try {
    const { data, error } = await db
      .from('ai_faq_entries')
      .select('question, answer')
      .eq('account_id', accountId)
      .eq('is_active', true)
    if (!error && Array.isArray(data)) {
      result.faqs = (data as Record<string, unknown>[])
        .filter(
          (row) =>
            typeof row.question === 'string' &&
            row.question.trim() &&
            typeof row.answer === 'string' &&
            row.answer.trim(),
        )
        .map((row) => ({
          question: (row.question as string).trim(),
          answer: (row.answer as string).trim(),
        }))
    }
  } catch (err) {
    console.warn('[ai sales] FAQs load failed (continuing without them):', err)
  }

  return result
}
