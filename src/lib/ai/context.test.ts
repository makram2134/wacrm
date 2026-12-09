import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { buildConversationContext } from './context'

/** Minimal fake matching the query chain in buildConversationContext:
 *  from().select().eq().in().order().limit() → { data, error }.
 *  It applies the content_type filter like the real query: rows with
 *  no content_type are treated as text (the old tests' shape). */
function fakeDb(rows: unknown[]): SupabaseClient {
  let allowedTypes: string[] | null = null
  const chain = {
    from: () => chain,
    select: () => chain,
    eq: () => chain,
    in: (_col: string, values: string[]) => {
      allowedTypes = values
      return chain
    },
    order: () => chain,
    limit: () =>
      Promise.resolve({
        data: (rows as { content_type?: string }[]).filter(
          (r) =>
            !allowedTypes ||
            allowedTypes.includes(r.content_type ?? 'text'),
        ),
        error: null,
      }),
  }
  return chain as unknown as SupabaseClient
}

describe('buildConversationContext', () => {
  it('maps sender_type to role and returns chronological order', async () => {
    // DB returns newest-first (created_at DESC); the fn reverses it.
    const rows = [
      { sender_type: 'customer', content_text: 'third' },
      { sender_type: 'agent', content_text: 'second' },
      { sender_type: 'customer', content_text: 'first' },
    ]
    const out = await buildConversationContext(fakeDb(rows), 'conv-1')
    expect(out).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'third' },
    ])
  })

  it('treats bot messages as assistant — but a lone bot turn is trimmed', async () => {
    // A context with no user turn at all would end with a model turn,
    // which Gemini rejects (400). Trimming leaves it empty so the
    // draft route reports "no messages" instead of failing at the
    // provider.
    const out = await buildConversationContext(
      fakeDb([{ sender_type: 'bot', content_text: 'auto reply' }]),
      'conv-1',
    )
    expect(out).toEqual([])
  })

  it('trims trailing assistant turns so the context ends with a user message', async () => {
    // DB returns newest-first; the fn reverses it. Chronological order:
    // user "first", assistant "second", user "third", assistant "fourth".
    const rows = [
      { sender_type: 'agent', content_text: 'fourth' },
      { sender_type: 'customer', content_text: 'third' },
      { sender_type: 'agent', content_text: 'second' },
      { sender_type: 'customer', content_text: 'first' },
    ]
    const out = await buildConversationContext(fakeDb(rows), 'conv-1')
    expect(out).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'third' },
    ])
  })

  it('returns empty when every text message is from the bot', async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'bot', content_text: 'second' },
        { sender_type: 'bot', content_text: 'first' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([])
  })

  it('drops empty / whitespace-only messages', async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_text: '   ' },
        { sender_type: 'customer', content_text: null },
        { sender_type: 'customer', content_text: 'real' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'user', content: 'real' }])
  })

  it('includes a transcribed voice note as a user turn', async () => {
    // A voice note whose transcript was persisted onto the audio row
    // (see persistVoiceTranscript) must survive into context — the
    // order it stated is the latest user turn.
    // DB returns newest-first; chronological order: 'hi', voice
    // transcript, agent confirmation (trimmed as trailing assistant).
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'agent', content_type: 'text', content_text: 'Ji, Rs 150 mein mil jayega' },
        {
          sender_type: 'customer',
          content_type: 'audio',
          content_text: '[Voice message] mujhe TikTok 1000 Likes lena hai',
        },
        { sender_type: 'customer', content_type: 'text', content_text: 'hi' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([
      { role: 'user', content: 'hi' },
      {
        role: 'user',
        content: '[Voice message] mujhe TikTok 1000 Likes lena hai',
      },
    ])
  })

  it('keeps the voice turn on the NEXT turn, so the bot stops re-asking "kya chahiye"', async () => {
    // Regression: the voice turn used to vanish from later turns
    // (audio rows were excluded), and the bot's own confirmation
    // then trimmed away as a trailing assistant turn — the model saw
    // no record of the order at all. Chronological order: 'hi',
    // voice order, bot confirmation, customer follow-up.
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_type: 'text', content_text: 'haan, bhej dein' },
        { sender_type: 'agent', content_type: 'text', content_text: 'Ji, TikTok 1000 Likes Rs 150, link bhej dein' },
        {
          sender_type: 'customer',
          content_type: 'audio',
          content_text: '[Voice message] mujhe TikTok 1000 Likes lena hai',
        },
        { sender_type: 'customer', content_type: 'text', content_text: 'hi' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([
      { role: 'user', content: 'hi' },
      {
        role: 'user',
        content: '[Voice message] mujhe TikTok 1000 Likes lena hai',
      },
      {
        role: 'assistant',
        content: 'Ji, TikTok 1000 Likes Rs 150, link bhej dein',
      },
      { role: 'user', content: 'haan, bhej dein' },
    ])
  })

  it('still excludes voice notes that were never transcribed', async () => {
    // An audio row with no transcript carries no text — it must not
    // appear in context (and must not become a phantom user turn).
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_type: 'audio', content_text: null },
        { sender_type: 'customer', content_type: 'text', content_text: 'hi' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'user', content: 'hi' }])
  })

  it('still excludes image / document / interactive rows', async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_type: 'image', content_text: 'a caption' },
        { sender_type: 'customer', content_type: 'text', content_text: 'hi' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'user', content: 'hi' }])
  })
})
