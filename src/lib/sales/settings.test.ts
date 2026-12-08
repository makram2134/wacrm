import { describe, it, expect, vi } from 'vitest'
import {
  DEFAULT_SALES_SETTINGS,
  defaultSalesSettings,
  loadSalesSettings,
  validateSalesSettings,
} from './settings'

describe('validateSalesSettings', () => {
  it('accepts the defaults', () => {
    expect(validateSalesSettings(DEFAULT_SALES_SETTINGS)).toEqual({
      ok: true,
      settings: DEFAULT_SALES_SETTINGS,
    })
  })

  it('rejects out-of-range percentages', () => {
    const result = validateSalesSettings({
      ...DEFAULT_SALES_SETTINGS,
      negotiation_max_discount_pct: 101,
      loyalty_discount_pct: -1,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors).toContain(
        'negotiation_max_discount_pct must be a whole number from 0 to 100',
      )
      expect(result.errors).toContain(
        'loyalty_discount_pct must be a whole number from 0 to 100',
      )
    }
  })

  it('rejects non-integer and non-boolean values', () => {
    const result = validateSalesSettings({
      ...DEFAULT_SALES_SETTINGS,
      loyalty_min_delivered_orders: 1.5,
      referral_enabled: 'yes',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.errors).toHaveLength(2)
  })

  it('rejects a non-object payload', () => {
    expect(validateSalesSettings(null)).toEqual({
      ok: false,
      errors: ['settings must be an object'],
    })
  })

  it('allows 0% discounts and 0 minimum orders', () => {
    const result = validateSalesSettings({
      negotiation_max_discount_pct: 0,
      loyalty_discount_pct: 0,
      loyalty_min_delivered_orders: 0,
      referral_discount_pct: 0,
      referral_enabled: false,
    })
    expect(result.ok).toBe(true)
  })
})

describe('defaultSalesSettings', () => {
  it('fills in the defaults for an account', () => {
    expect(defaultSalesSettings('acct-1')).toEqual({
      account_id: 'acct-1',
      ...DEFAULT_SALES_SETTINGS,
    })
  })
})

function fakeDb(result: { data: unknown; error: unknown }) {
  return {
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          maybeSingle: vi.fn(async () => result),
        })),
      })),
    })),
  } as never
}

describe('loadSalesSettings', () => {
  it('returns the stored row when it validates', async () => {
    const settings = await loadSalesSettings(
      fakeDb({
        data: {
          account_id: 'acct-1',
          negotiation_max_discount_pct: 20,
          loyalty_discount_pct: 10,
          loyalty_min_delivered_orders: 3,
          referral_discount_pct: 5,
          referral_enabled: false,
          updated_at: '2026-12-08T00:00:00Z',
        },
        error: null,
      }),
      'acct-1',
    )
    expect(settings.negotiation_max_discount_pct).toBe(20)
    expect(settings.referral_enabled).toBe(false)
  })

  it('fails open to defaults when there is no row', async () => {
    const settings = await loadSalesSettings(
      fakeDb({ data: null, error: null }),
      'acct-1',
    )
    expect(settings).toEqual(defaultSalesSettings('acct-1'))
  })

  it('fails open to defaults when the table is missing', async () => {
    const settings = await loadSalesSettings(
      fakeDb({
        data: null,
        error: { code: '42P01', message: 'relation does not exist' },
      }),
      'acct-1',
    )
    expect(settings).toEqual(defaultSalesSettings('acct-1'))
  })

  it('fails open to defaults when the stored row is invalid', async () => {
    const settings = await loadSalesSettings(
      fakeDb({
        data: { negotiation_max_discount_pct: 500 },
        error: null,
      }),
      'acct-1',
    )
    expect(settings).toEqual(defaultSalesSettings('acct-1'))
  })
})
