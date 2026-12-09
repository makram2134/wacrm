import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  buildChatLink,
  buildEmbedSnippet,
  digitsOnly,
  getBusinessName,
  getBusinessPhone,
} from './chat-links'

describe('digitsOnly', () => {
  it('strips +, spaces, dashes, and parentheses', () => {
    expect(digitsOnly('+92 (300) 123-4567')).toBe('923001234567')
  })
})

describe('buildChatLink', () => {
  it('builds the wa.me link with the fixed prefilled message', () => {
    expect(buildChatLink('+92 300 1234567', 'TikTok 1000 Likes')).toBe(
      'https://wa.me/923001234567?text=' +
        encodeURIComponent('Hi AH Vision, I want to order TikTok 1000 Likes'),
    )
  })

  it('normalises a local-format number', () => {
    const link = buildChatLink('0300-1234567', 'Canva Pro (1 Month)')
    expect(link.startsWith('https://wa.me/03001234567?text=')).toBe(true)
    expect(new URL(link).searchParams.get('text')).toBe(
      'Hi AH Vision, I want to order Canva Pro (1 Month)',
    )
  })
})

describe('buildEmbedSnippet', () => {
  it('contains a floating WhatsApp button linking to the business number', () => {
    const snippet = buildEmbedSnippet('+92 300 1234567')
    expect(snippet).toContain('https://wa.me/923001234567')
    expect(snippet).toContain('position:fixed')
    expect(snippet).toContain('Chat on WhatsApp')
    expect(snippet).toContain('<script>')
    expect(snippet).toContain('#00A884')
  })

  it('has no external asset references', () => {
    const snippet = buildEmbedSnippet('03001234567')
    expect(snippet).not.toContain('<img')
    expect(snippet).not.toContain('src="http')
  })
})

/** Minimal stub of the Supabase query chain used by getBusinessPhone. */
function stubDb(row: unknown, error: unknown = null) {
  return {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: row, error }),
        }),
      }),
    }),
  } as unknown as SupabaseClient
}

describe('getBusinessPhone', () => {
  it('returns the display number from Meta when connected', async () => {
    const verifyFn = vi.fn().mockResolvedValue({
      display_phone_number: '+92 300 1234567',
    })
    // Access token must decrypt: the test env ENCRYPTION_KEY is all-zero,
    // so encrypt with the same helper to build a valid ciphertext.
    const { encrypt } = await import('@/lib/whatsapp/encryption')
    const db = stubDb({
      phone_number_id: '12345',
      access_token: encrypt('test-token'),
      status: 'connected',
    })
    await expect(getBusinessPhone(db, 'acct-1', verifyFn)).resolves.toBe(
      '+92 300 1234567',
    )
    expect(verifyFn).toHaveBeenCalledWith({
      phoneNumberId: '12345',
      accessToken: 'test-token',
    })
  })

  it('returns null when WhatsApp is not connected', async () => {
    const verifyFn = vi.fn()
    const db = stubDb({ status: 'disconnected' })
    await expect(getBusinessPhone(db, 'acct-1', verifyFn)).resolves.toBeNull()
    expect(verifyFn).not.toHaveBeenCalled()
  })

  it('returns null when there is no config row', async () => {
    const verifyFn = vi.fn()
    const db = stubDb(null)
    await expect(getBusinessPhone(db, 'acct-1', verifyFn)).resolves.toBeNull()
  })

  it('returns null when the token cannot be decrypted', async () => {
    const verifyFn = vi.fn()
    const db = stubDb({
      phone_number_id: '12345',
      access_token: 'not-a-valid-ciphertext',
      status: 'connected',
    })
    await expect(getBusinessPhone(db, 'acct-1', verifyFn)).resolves.toBeNull()
    expect(verifyFn).not.toHaveBeenCalled()
  })

  it('returns null when Meta lookup fails — never guesses a number', async () => {
    const verifyFn = vi.fn().mockRejectedValue(new Error('Meta 500'))
    const { encrypt } = await import('@/lib/whatsapp/encryption')
    const db = stubDb({
      phone_number_id: '12345',
      access_token: encrypt('test-token'),
      status: 'connected',
    })
    await expect(getBusinessPhone(db, 'acct-1', verifyFn)).resolves.toBeNull()
  })

  it('returns null when Meta returns no display number', async () => {
    const verifyFn = vi.fn().mockResolvedValue({ display_phone_number: '' })
    const { encrypt } = await import('@/lib/whatsapp/encryption')
    const db = stubDb({
      phone_number_id: '12345',
      access_token: encrypt('test-token'),
      status: 'connected',
    })
    await expect(getBusinessPhone(db, 'acct-1', verifyFn)).resolves.toBeNull()
  })
})

describe('getBusinessName', () => {
  it('returns the verified name from Meta when connected', async () => {
    const verifyFn = vi.fn().mockResolvedValue({
      verified_name: 'AH Vision',
      display_phone_number: '+92 300 1234567',
    })
    const { encrypt } = await import('@/lib/whatsapp/encryption')
    const db = stubDb({
      phone_number_id: '12345',
      access_token: encrypt('test-token'),
      status: 'connected',
    })
    await expect(getBusinessName(db, 'acct-1', verifyFn)).resolves.toBe(
      'AH Vision',
    )
    expect(verifyFn).toHaveBeenCalledWith({
      phoneNumberId: '12345',
      accessToken: 'test-token',
    })
  })

  it('returns null when WhatsApp is not connected', async () => {
    const verifyFn = vi.fn()
    const db = stubDb({ status: 'disconnected' })
    await expect(getBusinessName(db, 'acct-1', verifyFn)).resolves.toBeNull()
    expect(verifyFn).not.toHaveBeenCalled()
  })

  it('returns null when Meta returns no verified name', async () => {
    const verifyFn = vi.fn().mockResolvedValue({ verified_name: '' })
    const { encrypt } = await import('@/lib/whatsapp/encryption')
    const db = stubDb({
      phone_number_id: '12345',
      access_token: encrypt('test-token'),
      status: 'connected',
    })
    await expect(getBusinessName(db, 'acct-1', verifyFn)).resolves.toBeNull()
  })

  it('returns null when Meta lookup fails — never guesses a name', async () => {
    const verifyFn = vi.fn().mockRejectedValue(new Error('Meta 500'))
    const { encrypt } = await import('@/lib/whatsapp/encryption')
    const db = stubDb({
      phone_number_id: '12345',
      access_token: encrypt('test-token'),
      status: 'connected',
    })
    await expect(getBusinessName(db, 'acct-1', verifyFn)).resolves.toBeNull()
  })
})
