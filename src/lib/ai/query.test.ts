import { describe, it, expect, vi } from 'vitest'
import { latestInboundMessage, latestUserMessage } from './query'

describe('latestUserMessage', () => {
  it('returns the most recent user turn', () => {
    expect(
      latestUserMessage([
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'latest' },
      ]),
    ).toBe('latest')
  })

  it('falls back to the last message when none are user', () => {
    expect(
      latestUserMessage([{ role: 'assistant', content: 'only assistant' }]),
    ).toBe('only assistant')
  })

  it('returns empty string for no messages', () => {
    expect(latestUserMessage([])).toBe('')
  })
})

describe('latestInboundMessage', () => {
  function fakeDb(rows: unknown[] | null, error: { message: string } | null = null) {
    const chain: Record<string, unknown> = {}
    chain.select = vi.fn(() => chain)
    chain.eq = vi.fn(() => chain)
    chain.order = vi.fn(() => chain)
    chain.limit = vi.fn(() => Promise.resolve({ data: rows, error }))
    return { from: () => chain } as never
  }

  it('returns the message matching the inbound wamid', async () => {
    const row = {
      content_type: 'audio',
      content_text: null,
      media_url: 'https://example.supabase.co/voice.ogg',
      media_type: 'audio/ogg; codecs=opus',
    }
    const db = fakeDb([row])
    const found = await latestInboundMessage(db, 'conv-1', 'wamid.1')
    expect(found).toEqual(row)
  })

  it('falls back to the latest customer message when the wamid misses', async () => {
    // First call (wamid lookup) returns nothing; second (latest customer) returns the row.
    const row = {
      content_type: 'text',
      content_text: 'hi',
      media_url: null,
      media_type: null,
    }
    const calls: unknown[][] = []
    const chain: Record<string, unknown> = {}
    chain.select = vi.fn(() => chain)
    chain.eq = vi.fn(() => chain)
    chain.order = vi.fn(() => chain)
    chain.limit = vi.fn(() => {
      calls.push([])
      return Promise.resolve({
        data: calls.length === 1 ? [] : [row],
        error: null,
      })
    })
    const db = { from: () => chain }
    const found = await latestInboundMessage(db as never, 'conv-1', 'wamid.missing')
    expect(found).toEqual(row)
  })

  it('returns null when there is no customer message', async () => {
    const found = await latestInboundMessage(fakeDb([]), 'conv-1')
    expect(found).toBeNull()
  })

  it('returns null on a failed lookup instead of throwing', async () => {
    const found = await latestInboundMessage(
      fakeDb(null, { message: 'boom' }),
      'conv-1',
    )
    expect(found).toBeNull()
  })
})
