import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { FALLBACK_PRICES } from '@/lib/store-prices'
import {
  getBuyingIntentForConversation,
  getBuyingIntentsForConversations,
  isUuid,
  NO_BUYING_INTENT,
} from './buying-intent-service'

type Row = { id: string; conversation_id: string; content_text: string | null }

/** Fake supabase: .from('messages').select().eq()... / .in()... */
function makeDb(rows: Row[], opts?: { throwAll?: boolean }) {
  const query = {
    select: () => query,
    eq: () => query,
    in: () => query,
    order: () => query,
    limit: () => {
      if (opts?.throwAll) throw new Error('db down')
      return Promise.resolve({ data: rows.slice(0, 1), error: null })
    },
  }
  const batchQuery = {
    select: () => batchQuery,
    eq: () => batchQuery,
    in: () => batchQuery,
    order: () => {
      if (opts?.throwAll) throw new Error('db down')
      return Promise.resolve({ data: rows, error: null })
    },
  }
  return {
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            eq: () => ({
              order: () => ({
                limit: query.limit,
              }),
            }),
          }),
        }),
        in: () => ({
          eq: () => ({
            eq: () => ({
              order: batchQuery.order,
            }),
          }),
        }),
      }),
    }),
  } as unknown as SupabaseClient
}

describe('isUuid', () => {
  it('accepts UUIDs and rejects anything else', () => {
    expect(isUuid('123e4567-e89b-12d3-a456-426614174000')).toBe(true)
    expect(isUuid('not-a-uuid')).toBe(false)
    expect(isUuid('123e4567-e89b-12d3-a456')).toBe(false)
    expect(isUuid('')).toBe(false)
  })
})

describe('getBuyingIntentForConversation', () => {
  it('detects intent from the latest customer message', async () => {
    const db = makeDb([
      { id: 'msg-1', conversation_id: 'conv-1', content_text: 'TikTok 1000 Likes bhej do' },
    ])
    const result = await getBuyingIntentForConversation(db, 'conv-1', FALLBACK_PRICES)
    expect(result).toEqual({
      intent: true,
      serviceName: 'TikTok 1000 Likes',
      confidence: 'high',
      messageId: 'msg-1',
    })
  })

  it('returns no intent when there is no customer text', async () => {
    const db = makeDb([])
    const result = await getBuyingIntentForConversation(db, 'conv-1', FALLBACK_PRICES)
    expect(result).toEqual(NO_BUYING_INTENT)
  })

  it('fails open (no intent, never throws) when the DB throws', async () => {
    const db = makeDb([], { throwAll: true })
    await expect(
      getBuyingIntentForConversation(db, 'conv-1', FALLBACK_PRICES),
    ).resolves.toEqual(NO_BUYING_INTENT)
  })
})

describe('getBuyingIntentsForConversations', () => {
  it('returns one result per conversation from the latest message each', async () => {
    const db = makeDb([
      { id: 'msg-2', conversation_id: 'conv-1', content_text: 'TikTok 1000 Likes bhej do' },
      { id: 'msg-1', conversation_id: 'conv-1', content_text: 'price kya hai?' },
      { id: 'msg-3', conversation_id: 'conv-2', content_text: 'Assalam o alaikum' },
    ])
    const results = await getBuyingIntentsForConversations(
      db,
      ['conv-1', 'conv-2', 'conv-3'],
      FALLBACK_PRICES,
    )
    expect(results['conv-1']).toEqual({
      intent: true,
      serviceName: 'TikTok 1000 Likes',
      confidence: 'high',
    })
    expect(results['conv-2']).toEqual({
      intent: false,
      serviceName: null,
      confidence: 'low',
    })
    // No messages at all → no intent, still present.
    expect(results['conv-3']).toEqual({
      intent: false,
      serviceName: null,
      confidence: 'low',
    })
  })

  it('fails open with no-intent results when the DB throws', async () => {
    const db = makeDb([], { throwAll: true })
    const results = await getBuyingIntentsForConversations(db, ['conv-1'], FALLBACK_PRICES)
    expect(results['conv-1']).toEqual({
      intent: false,
      serviceName: null,
      confidence: 'low',
    })
  })
})
