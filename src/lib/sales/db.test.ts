import { describe, it, expect } from 'vitest'
import { isMissingColumnError, isMissingTableError } from './db'

describe('isMissingTableError', () => {
  it('recognises PostgREST/Supabase missing-table errors', () => {
    expect(isMissingTableError({ code: '42P01' })).toBe(true)
    expect(isMissingTableError({ code: 'PGRST205' })).toBe(true)
    expect(
      isMissingTableError({ message: 'Could not find the table public.bundles' }),
    ).toBe(true)
    expect(
      isMissingTableError({ message: 'relation "public.bundles" does not exist' }),
    ).toBe(true)
  })

  it('rejects other errors', () => {
    expect(isMissingTableError({ code: '23505', message: 'duplicate key' })).toBe(false)
    expect(isMissingTableError(null)).toBe(false)
    expect(isMissingTableError('oops')).toBe(false)
  })
})

describe('isMissingColumnError', () => {
  it('recognises missing-column errors', () => {
    expect(isMissingColumnError({ code: '42703' })).toBe(true)
    expect(
      isMissingColumnError({ message: 'column "discount_rs" does not exist' }),
    ).toBe(true)
  })

  it('rejects other errors', () => {
    expect(isMissingColumnError({ code: '42P01' })).toBe(false)
    expect(isMissingColumnError(null)).toBe(false)
  })
})
