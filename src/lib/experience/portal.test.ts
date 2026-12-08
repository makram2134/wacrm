import { describe, expect, it } from 'vitest'
import {
  PORTAL_TOKEN_TTL_DAYS,
  generatePortalToken,
  hashPortalToken,
  isPortalTokenExpired,
  isValidPortalTokenFormat,
  portalExpiresAt,
  portalUrl,
} from './portal'

describe('generatePortalToken', () => {
  it('mints a 43-char base64url token with a 64-char hex hash', () => {
    const { token, hash } = generatePortalToken()
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(hash).toBe(hashPortalToken(token))
  })

  it('mints a different token every time', () => {
    const a = generatePortalToken()
    const b = generatePortalToken()
    expect(a.token).not.toBe(b.token)
    expect(a.hash).not.toBe(b.hash)
  })
})

describe('hashPortalToken', () => {
  it('is deterministic', () => {
    expect(hashPortalToken('abc')).toBe(hashPortalToken('abc'))
  })

  it('differs for different tokens', () => {
    expect(hashPortalToken('abc')).not.toBe(hashPortalToken('abd'))
  })
})

describe('isValidPortalTokenFormat', () => {
  it('accepts a minted token', () => {
    expect(isValidPortalTokenFormat(generatePortalToken().token)).toBe(true)
  })

  it('rejects short, long and non-base64url strings', () => {
    expect(isValidPortalTokenFormat('')).toBe(false)
    expect(isValidPortalTokenFormat('abc')).toBe(false)
    expect(isValidPortalTokenFormat('a'.repeat(42))).toBe(false)
    expect(isValidPortalTokenFormat('a'.repeat(44))).toBe(false)
    expect(isValidPortalTokenFormat('a'.repeat(42) + '+')).toBe(false)
    expect(isValidPortalTokenFormat('a'.repeat(42) + '/')).toBe(false)
    expect(isValidPortalTokenFormat('a'.repeat(42) + '=')).toBe(false)
  })
})

describe('portalExpiresAt', () => {
  it('is exactly 30 days after now', () => {
    const now = new Date('2026-12-08T12:00:00.000Z')
    expect(portalExpiresAt(now).toISOString()).toBe(
      '2027-01-07T12:00:00.000Z',
    )
    expect(PORTAL_TOKEN_TTL_DAYS).toBe(30)
  })
})

describe('isPortalTokenExpired', () => {
  const now = new Date('2026-12-08T12:00:00.000Z')

  it('is false before expiry and true at/after expiry', () => {
    expect(isPortalTokenExpired('2026-12-09T12:00:00.000Z', now)).toBe(false)
    expect(isPortalTokenExpired('2026-12-08T12:00:00.000Z', now)).toBe(true)
    expect(isPortalTokenExpired('2026-12-07T12:00:00.000Z', now)).toBe(true)
  })

  it('accepts a Date as well as a string', () => {
    expect(isPortalTokenExpired(new Date('2027-01-01T00:00:00.000Z'), now)).toBe(
      false,
    )
  })
})

describe('portalUrl', () => {
  it('builds /portal/<token> and tolerates a trailing slash', () => {
    expect(portalUrl('tok123', 'https://app.test')).toBe(
      'https://app.test/portal/tok123',
    )
    expect(portalUrl('tok123', 'https://app.test/')).toBe(
      'https://app.test/portal/tok123',
    )
  })
})
