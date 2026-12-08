import { describe, it, expect } from 'vitest'
import { parseReferralCode, referralCodeForContact } from './referrals'

describe('referralCodeForContact', () => {
  it('builds a deterministic code from the contact id', () => {
    expect(
      referralCodeForContact({ id: '3f9a2c11-1111-2222-3333-444455556666' }),
    ).toBe('AH-3F9A2C')
  })

  it('is stable for the same contact and differs across contacts', () => {
    const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    expect(referralCodeForContact({ id })).toBe(
      referralCodeForContact({ id }),
    )
    expect(referralCodeForContact({ id })).not.toBe(
      referralCodeForContact({ id: 'bbbbbbbb-1111-2222-3333-444455556666' }),
    )
  })
})

describe('parseReferralCode', () => {
  it('extracts a code from a customer message', () => {
    expect(parseReferralCode('my code is AH-3F9A2C please')).toBe('AH-3F9A2C')
  })

  it('normalizes a lowercase code', () => {
    expect(parseReferralCode('use ah-3f9a2c')).toBe('AH-3F9A2C')
  })

  it('returns null when there is no code', () => {
    expect(parseReferralCode('hello, what is the price?')).toBeNull()
    expect(parseReferralCode('AH-123')).toBeNull()
    expect(parseReferralCode('')).toBeNull()
  })
})
