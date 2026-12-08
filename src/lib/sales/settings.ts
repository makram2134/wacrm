/**
 * Sales settings (AI Sales Engine, Phase 1).
 *
 * One row per account in `sales_settings` (migration 074). No row
 * yet means the defaults below apply — every reader must fail
 * open to them, including when the table does not exist yet
 * (migration not applied).
 */
import type { SupabaseClient } from '@supabase/supabase-js'

export interface SalesSettings {
  account_id: string
  negotiation_max_discount_pct: number
  loyalty_discount_pct: number
  loyalty_min_delivered_orders: number
  referral_discount_pct: number
  referral_enabled: boolean
  updated_at?: string | null
}

/** Settings values without the account scoping / timestamps. */
export type SalesSettingsValues = Omit<
  SalesSettings,
  'account_id' | 'updated_at'
>

export const DEFAULT_SALES_SETTINGS: SalesSettingsValues = {
  negotiation_max_discount_pct: 10,
  loyalty_discount_pct: 5,
  loyalty_min_delivered_orders: 2,
  referral_discount_pct: 5,
  referral_enabled: true,
}

export function defaultSalesSettings(accountId: string): SalesSettings {
  return { account_id: accountId, ...DEFAULT_SALES_SETTINGS }
}

function isIntInRange(value: unknown, min: number, max: number): boolean {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  )
}

/**
 * Validate a settings payload (PUT body or stored row). Returns the
 * cleaned values or the list of problems — out-of-range values are
 * rejected, never silently clamped, so a bad admin save cannot
 * quietly widen a discount ceiling.
 */
export function validateSalesSettings(
  input: unknown,
): { ok: true; settings: SalesSettingsValues } | { ok: false; errors: string[] } {
  const errors: string[] = []
  if (!input || typeof input !== 'object') {
    return { ok: false, errors: ['settings must be an object'] }
  }
  const body = input as Record<string, unknown>

  const pick = (key: keyof SalesSettingsValues): unknown => body[key]

  if (!isIntInRange(pick('negotiation_max_discount_pct'), 0, 100)) {
    errors.push('negotiation_max_discount_pct must be a whole number from 0 to 100')
  }
  if (!isIntInRange(pick('loyalty_discount_pct'), 0, 100)) {
    errors.push('loyalty_discount_pct must be a whole number from 0 to 100')
  }
  if (!isIntInRange(pick('loyalty_min_delivered_orders'), 0, 1000)) {
    errors.push('loyalty_min_delivered_orders must be a whole number from 0 to 1000')
  }
  if (!isIntInRange(pick('referral_discount_pct'), 0, 100)) {
    errors.push('referral_discount_pct must be a whole number from 0 to 100')
  }
  if (typeof pick('referral_enabled') !== 'boolean') {
    errors.push('referral_enabled must be true or false')
  }

  if (errors.length > 0) return { ok: false, errors }

  return {
    ok: true,
    settings: {
      negotiation_max_discount_pct: body.negotiation_max_discount_pct as number,
      loyalty_discount_pct: body.loyalty_discount_pct as number,
      loyalty_min_delivered_orders: body.loyalty_min_delivered_orders as number,
      referral_discount_pct: body.referral_discount_pct as number,
      referral_enabled: body.referral_enabled as boolean,
    },
  }
}

/**
 * Load the account's settings row. Fail-open: a missing row, a
 * missing table (migration 074 not applied yet) or any read error
 * returns the defaults, so the AI and the orders API keep working
 * with the standard discount policy instead of failing.
 */
export async function loadSalesSettings(
  db: SupabaseClient,
  accountId: string,
): Promise<SalesSettings> {
  const fallback = defaultSalesSettings(accountId)
  try {
    const { data, error } = await db
      .from('sales_settings')
      .select('*')
      .eq('account_id', accountId)
      .maybeSingle()
    if (error || !data) return fallback
    const validated = validateSalesSettings(data)
    if (!validated.ok) return fallback
    return {
      account_id: accountId,
      ...validated.settings,
      updated_at: (data as { updated_at?: string | null }).updated_at ?? null,
    }
  } catch {
    return fallback
  }
}
