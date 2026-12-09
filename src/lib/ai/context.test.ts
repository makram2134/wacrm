import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { buildConversationContext } from './context'

/** Minimal fake matching the query chain in buildConversationContext:
 *  from().select().eq().in().lte().order().limit() → { data, error }.
 *  It applies the content_type filter like the real query, the
 *  `before` cutoff (rows with created_at <= before), the
 *  newest-first order, and the limit — rows with no content_type
 *  are treated as text (the old tests' shape). */
function fakeDb(rows: unknown[]): SupabaseClient {
  let allowedTypes: string[] | null = null
  let before: string | null = null
  let limitN = 20
  const chain = {
    from: () => chain,
    select: () => chain,
    eq: () => chain,
    in: (_col: string, values: string[]) => {
      allowedTypes = values
      return chain
    },
    lte: (_col: string, value: string) => {
      before = value
      return chain
    },
    order: () => chain,
    limit: (n: number) => {
      limitN = n
      return Promise.resolve({
        data: (rows as { content_type?: string; created_at?: string }[])
          .filter(
            (r) =>
              (!allowedTypes ||
                allowedTypes.includes(r.content_type ?? 'text')) &&
              (before === null ||
                (r.created_at ?? '') === '' ||
                r.created_at! <= before),
          )
          .sort((a, b) =>
            (b.created_at ?? '').localeCompare(a.created_at ?? ''),
          )
          .slice(0, limitN),
        error: null,
      })
    },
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

describe('buildConversationContext with before — receipt window (live FAIL 1)', () => {
  // Real Dental Clinic turns (conversation
  // d53a226e-fb03-4d1a-98aa-0bbfd81b19bc, receipt message
  // 2828e975-48a0-4fe3-abb0-8bbb65217b17 sent 2026-12-08T12:53:11Z).
  // Texts are verbatim from the DB; the post-receipt tail is the
  // real shape — untranscribed voice notes and '۔' dots, which by
  // Dec 9 had pushed the whole likes deal out of the last-20
  // window. Rows are given newest-first, as the query returns.
  const RECEIPT_AT = '2026-12-08T12:53:11.000Z'
  const preReceipt = [
    {
      sender_type: 'bot',
      content_type: 'text',
      content_text:
        'جی بالکل Brother! جیسے ہی آپ پیمنٹ کا اسکرین شاٹ بھیجیں گے، ہم فوراً آپ کا آرڈر پروسیس کر کے آگے فارورڈ کر دیں گے۔ 😊',
      created_at: '2026-12-08T12:51:07.021149+00:00',
    },
    {
      sender_type: 'customer',
      content_type: 'text',
      content_text: 'اگر پیمنٹ بیجدیا پر ویڈیو شیر کرے اپکو پر آپ آگے لیکر جایگے',
      created_at: '2026-12-08T12:50:46+00:00',
    },
    {
      sender_type: 'bot',
      content_type: 'text',
      content_text:
        '1000 TikTok Likes ki price *Rs 150* hai. Order confirm karne ke liye payment details share kar doon? 😊',
      created_at: '2026-12-08T12:46:57.978397+00:00',
    },
    {
      sender_type: 'customer',
      content_type: 'text',
      content_text: '1000',
      created_at: '2026-12-08T12:46:42+00:00',
    },
    {
      sender_type: 'bot',
      content_type: 'text',
      content_text:
        'ٹیک ٹوک کے 1000 لائکس (Low Quality) صرف *Rs 150* میں دستیاب ہیں، اور عام 1000 لائکس *Rs 150* کے ہیں۔ آپ کو کتنے لائکس چاہیے؟ 😊',
      created_at: '2026-12-08T12:46:14.355337+00:00',
    },
    {
      sender_type: 'customer',
      content_type: 'text',
      content_text: 'لایکس',
      created_at: '2026-12-08T12:45:48+00:00',
    },
  ]
  // 20 post-receipt rows (newest-first): 17 empty voice notes +
  // 3 '۔' dots — exactly the shape of the real Dec 9 tail.
  const postReceiptTail = [
    { sender_type: 'agent', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:27:38.749847+00:00' },
    { sender_type: 'agent', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:26:50.078704+00:00' },
    { sender_type: 'customer', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:25:25+00:00' },
    { sender_type: 'agent', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:25:24.380775+00:00' },
    { sender_type: 'customer', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:24:15+00:00' },
    { sender_type: 'agent', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:23:59.775445+00:00' },
    { sender_type: 'agent', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:23:07.607838+00:00' },
    { sender_type: 'customer', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:22:19+00:00' },
    { sender_type: 'agent', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:21:12.031472+00:00' },
    { sender_type: 'customer', content_type: 'text', content_text: '۔', created_at: '2026-12-09T05:19:51+00:00' },
    { sender_type: 'customer', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:19:21+00:00' },
    { sender_type: 'agent', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:18:16.45519+00:00' },
    { sender_type: 'customer', content_type: 'text', content_text: '۔', created_at: '2026-12-09T05:18:08+00:00' },
    { sender_type: 'customer', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:16:59+00:00' },
    { sender_type: 'agent', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:16:46.911992+00:00' },
    { sender_type: 'customer', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:15:35+00:00' },
    { sender_type: 'agent', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:15:30.42767+00:00' },
    { sender_type: 'customer', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:15:13+00:00' },
    { sender_type: 'agent', content_type: 'audio', content_text: null, created_at: '2026-12-09T05:14:35.511673+00:00' },
    { sender_type: 'customer', content_type: 'text', content_text: '۔', created_at: '2026-12-09T05:13:54+00:00' },
  ]
  const allRows = [...postReceiptTail, ...preReceipt]

  it('reproduces the live failure without before: only three dots', async () => {
    // This is what the model actually saw live on 2026-12-09
    // 12:53–12:58 PKT — hence DEAL UNCLEAR twice.
    const out = await buildConversationContext(fakeDb(allRows), 'conv-1')
    expect(out).toEqual([
      { role: 'user', content: '۔' },
      { role: 'user', content: '۔' },
      { role: 'user', content: '۔' },
    ])
  })

  it('windows on the receipt: returns the pre-receipt deal turns, not the tail', async () => {
    const out = await buildConversationContext(
      fakeDb(allRows),
      'conv-1',
      undefined,
      RECEIPT_AT,
    )
    const joined = out.map((m) => m.content).join('\n')
    expect(joined).toContain('1000 TikTok Likes ki price *Rs 150* hai.')
    expect(joined).toContain('1000 لائکس (Low Quality)')
    expect(joined).toContain('Rs 150')
    // No post-receipt turn leaks in (no dots-only tail, no views talk).
    expect(out).toHaveLength(5)
    expect(out.map((m) => m.content)).not.toContain('ye wala de do')
    // Trailing assistant turn (the 12:51 bot reply) is trimmed so
    // the context ends with the customer's 12:50 turn — the deal
    // quotes are interior turns and survive.
    expect(out[out.length - 1]).toEqual({
      role: 'user',
      content: 'اگر پیمنٹ بیجدیا پر ویڈیو شیر کرے اپکو پر آپ آگے لیکر جایگے',
    })
  })

  it('ignores a before cutoff in the future (whole conversation)', async () => {
    const out = await buildConversationContext(
      fakeDb(allRows),
      'conv-1',
      undefined,
      '2026-12-10T00:00:00.000Z',
    )
    // Recent tail again — the cutoff only helps when it is the
    // receipt time, not an arbitrary later time.
    expect(out).toEqual([
      { role: 'user', content: '۔' },
      { role: 'user', content: '۔' },
      { role: 'user', content: '۔' },
    ])
  })
})
