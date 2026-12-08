import { describe, it, expect } from 'vitest'
import { normalizePromoCode, validatePromoInput } from './promo-codes'

describe('normalizePromoCode', () => {
  it('trims and uppercases', () => {
    expect(normalizePromoCode('  save10 ')).toBe('SAVE10')
  })
})

describe('validatePromoInput', () => {
  it('accepts a full percent promo', () => {
    expect(
      validatePromoInput({
        code: ' save10 ',
        discount_type: 'percent',
        discount_value: 10,
      }),
    ).toEqual({
      ok: true,
      values: { code: 'SAVE10', discount_type: 'percent', discount_value: 10 },
    })
  })

  it('accepts a flat promo with expiry and use limit', () => {
    const result = validatePromoInput({
      code: 'FLAT50',
      discount_type: 'flat',
      discount_value: 50,
      expires_at: '2027-01-01T00:00:00Z',
      max_uses: 20,
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.values.max_uses).toBe(20)
      expect(result.values.expires_at).toBe('2027-01-01T00:00:00.000Z')
    }
  })

  it('rejects a percent over 100', () => {
    expect(
      validatePromoInput({
        code: 'X',
        discount_type: 'percent',
        discount_value: 150,
      }),
    ).toEqual({
      ok: false,
      error: 'a percent discount cannot be more than 100',
    })
  })

  it('rejects a bad type, value, expiry and use limit', () => {
    expect(
      validatePromoInput({
        code: 'X',
        discount_type: 'bogus',
        discount_value: 10,
      }).ok,
    ).toBe(false)
    expect(
      validatePromoInput({
        code: 'X',
        discount_type: 'flat',
        discount_value: 0,
      }).ok,
    ).toBe(false)
    expect(
      validatePromoInput({
        code: 'X',
        discount_type: 'flat',
        discount_value: 10,
        expires_at: 'not a date',
      }).ok,
    ).toBe(false)
    expect(
      validatePromoInput({
        code: 'X',
        discount_type: 'flat',
        discount_value: 10,
        max_uses: 0,
      }).ok,
    ).toBe(false)
  })

  it('accepts a partial update', () => {
    expect(validatePromoInput({ is_active: false }, true)).toEqual({
      ok: true,
      values: { is_active: false },
    })
  })
})
