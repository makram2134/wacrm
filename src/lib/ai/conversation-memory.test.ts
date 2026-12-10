import { describe, it, expect } from 'vitest'
import {
  buildConversationSummary,
  buildMemoryAwareHandoffFallback,
  buildMemorySection,
  loadConversationMemory,
  refreshConversationMemory,
  saveConversationMemory,
  upsertConversationMemory,
  type ConversationMemory,
} from './conversation-memory'
import type { ChatMessage } from './types'

// --- Fake Supabase client (in-memory) --------------------------

function createFakeDb() {
  const memories = new Map<string, Record<string, unknown>>()
  let pastOrders: Record<string, unknown>[] = []
  let throwOnRead = false
  let throwOnWrite = false

  const db = {
    memories,
    setPastOrders(rows: Record<string, unknown>[]) {
      pastOrders = rows
    },
    setThrowOnRead(value: boolean) {
      throwOnRead = value
    },
    setThrowOnWrite(value: boolean) {
      throwOnWrite = value
    },
    from(table: string) {
      if (table === 'orders') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          limit: () =>
            Promise.resolve({ data: pastOrders, error: null }),
        }
        return chain
      }
      // conversation_memories
      const eqArgs: Record<string, string> = {}
      const chain = {
        select: () => chain,
        eq: (col: string, val: string) => {
          eqArgs[col] = val
          return chain
        },
        maybeSingle: () => {
          if (throwOnRead) throw new Error('relation does not exist')
          const row = memories.get(eqArgs.conversation_id)
          return Promise.resolve({ data: row ?? null, error: null })
        },
        upsert: (row: Record<string, unknown>) => {
          if (throwOnWrite) throw new Error('relation does not exist')
          memories.set(String(row.conversation_id), { ...row })
          return Promise.resolve({ error: null })
        },
      }
      return chain
    },
  }
  return db
}

const PRICE_ENTRIES = [
  { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [150] },
  { category: 'TikTok', name: 'TikTok 1000 Followers', prices: [459] },
]

function memory(overrides: Partial<ConversationMemory> = {}): ConversationMemory {
  return {
    conversationId: 'conv-1',
    accountId: 'acct-1',
    contactId: 'contact-1',
    summary:
      'Latest request: mujhe TikTok 1000 Likes chahiye\nDetails already given: TikTok 1000 Likes x1000 @ Rs 150',
    updatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    ...overrides,
  }
}

describe('loadConversationMemory / saveConversationMemory', () => {
  it('saves then loads the same conversation’s memory', async () => {
    const db = createFakeDb()
    await saveConversationMemory(db as never, {
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      summary: 'Latest request: hi',
    })
    const loaded = await loadConversationMemory(db as never, 'conv-1')
    expect(loaded?.summary).toBe('Latest request: hi')
    expect(loaded?.accountId).toBe('acct-1')
    expect(loaded?.contactId).toBe('contact-1')
    // Expiry is ~24h out.
    const ttl = new Date(loaded!.expiresAt).getTime() - Date.now()
    expect(ttl).toBeGreaterThan(23 * 60 * 60 * 1000)
    expect(ttl).toBeLessThanOrEqual(24 * 60 * 60 * 1000)
  })

  it('upsertConversationMemory is the same save (alias)', async () => {
    const db = createFakeDb()
    await upsertConversationMemory(db as never, {
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: null,
      summary: 'Latest request: hi',
    })
    expect(db.memories.has('conv-1')).toBe(true)
  })

  it('returns null when there is no memory', async () => {
    const db = createFakeDb()
    await expect(
      loadConversationMemory(db as never, 'conv-unknown'),
    ).resolves.toBeNull()
  })

  it('ignores expired memory (expires_at <= now)', async () => {
    const db = createFakeDb()
    await saveConversationMemory(db as never, {
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      summary: 'Latest request: hi',
    })
    // Age the row past its 24h expiry.
    const row = db.memories.get('conv-1')!
    row.expires_at = new Date(Date.now() - 1000).toISOString()
    await expect(
      loadConversationMemory(db as never, 'conv-1'),
    ).resolves.toBeNull()
  })

  it('never loads another conversation’s memory (isolation)', async () => {
    const db = createFakeDb()
    await saveConversationMemory(db as never, {
      accountId: 'acct-1',
      conversationId: 'conv-A',
      contactId: 'contact-A',
      summary: 'Details already given: TikTok 1000 Likes x1000 @ Rs 150',
    })
    await saveConversationMemory(db as never, {
      accountId: 'acct-1',
      conversationId: 'conv-B',
      contactId: 'contact-B',
      summary: 'Details already given: CapCut Pro Android (Monthly) @ Rs 1500',
    })
    const a = await loadConversationMemory(db as never, 'conv-A')
    const b = await loadConversationMemory(db as never, 'conv-B')
    expect(a?.summary).toContain('TikTok 1000 Likes')
    expect(a?.summary).not.toContain('CapCut')
    expect(b?.summary).toContain('CapCut Pro Android')
    expect(b?.summary).not.toContain('TikTok 1000 Likes')
  })

  it('fails open when the table is missing: load returns null, save resolves', async () => {
    const db = createFakeDb()
    db.setThrowOnRead(true)
    db.setThrowOnWrite(true)
    await expect(
      loadConversationMemory(db as never, 'conv-1'),
    ).resolves.toBeNull()
    await expect(
      saveConversationMemory(db as never, {
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: null,
        summary: 'Latest request: hi',
      }),
    ).resolves.toBeUndefined()
  })
})

describe('buildMemorySection', () => {
  it('renders the header and the stored summary', () => {
    const section = buildMemorySection(memory())
    expect(section).toContain('Conversation memory (last 24h)')
    expect(section).toContain('TikTok 1000 Likes')
    expect(section).toContain('Rs 150')
  })

  it('renders nothing for null / empty memory', () => {
    expect(buildMemorySection(null)).toBe('')
    expect(buildMemorySection(undefined)).toBe('')
    expect(buildMemorySection(memory({ summary: '   ' }))).toBe('')
  })
})

describe('buildMemoryAwareHandoffFallback (2026-12-10 memory guard)', () => {
  // Same generic-re-ask pattern as the follow-up sequences test:
  // a memory-aware fallback must never ask "aapko kya chahiye".
  const genericReAsk =
    /(aapko|apko)\s+kya\s+chahiye|kya\s+chahiye\s+aapko|kis\s+service\s+(ki\s+)?(zaroorat|chahiye)|konsi\s+service\s+chahiye|what\s+do\s+you\s+(want|need)|what\s+would\s+you\s+like/i

  it('names the stored service and asks only to confirm proceeding — never re-asks', () => {
    const fallback = buildMemoryAwareHandoffFallback(memory())
    expect(fallback).not.toBeNull()
    expect(fallback).toContain('TikTok 1000 Likes x1000')
    expect(fallback).not.toMatch(genericReAsk)
    expect(fallback).toContain('confirm kar dein')
  })

  it('never re-quotes the stored price in the fallback', () => {
    const fallback = buildMemoryAwareHandoffFallback(memory())
    expect(fallback).not.toMatch(/Rs\s*\d/)
    expect(fallback).not.toContain('150')
  })

  it('quotes the latest request back when no details line is stored', () => {
    const fallback = buildMemoryAwareHandoffFallback(
      memory({
        summary: 'Latest request: mujhe TikTok likes chahiye, price bata dein',
      }),
    )
    expect(fallback).not.toBeNull()
    expect(fallback).toContain('mujhe TikTok likes chahiye, price bata dein')
    expect(fallback).not.toMatch(genericReAsk)
  })

  it('returns null when there is no memory, an empty summary, or only a greeting', () => {
    expect(buildMemoryAwareHandoffFallback(null)).toBeNull()
    expect(buildMemoryAwareHandoffFallback(undefined)).toBeNull()
    expect(
      buildMemoryAwareHandoffFallback(memory({ summary: '   ' })),
    ).toBeNull()
    expect(
      buildMemoryAwareHandoffFallback(
        memory({ summary: 'Latest request: hi' }),
      ),
    ).toBeNull()
  })

  it('returns null when the details line carries only a price, no service', () => {
    expect(
      buildMemoryAwareHandoffFallback(
        memory({ summary: 'Details already given: @ Rs 150' }),
      ),
    ).toBeNull()
  })
})

describe('buildMemoryAwareHandoffFallback — stale-context fix (2026-12-10)', () => {
  // Live case: conversation 4d0cb6c7 ("Hacker Net") — the stored
  // memory's latest request was still the previous message
  // "Mashallah 🔥" (refresh lands after the reply) while the
  // customer had just asked whether a permanently banned Facebook
  // ID can be recovered. The model returned only [[HANDOFF]] and
  // the fallback quoted the OLD message. The actual latest inbound
  // must win over the stored request.
  const FB_QUESTION =
    "Dear muje ap ye btao k fb ki Meri khud ki I'd permanent ban ho Gai h wo recover ho sakti h kia ??"
  const staleMemory = () =>
    memory({ summary: 'Latest request: Mashallah 🔥' })

  it('quotes the actual latest question, never the stale stored request', () => {
    const fallback = buildMemoryAwareHandoffFallback(
      staleMemory(),
      FB_QUESTION,
    )
    expect(fallback).not.toBeNull()
    expect(fallback).toContain('permanent ban')
    expect(fallback).toContain('recover ho sakti h kia')
    expect(fallback).not.toContain('Mashallah')
  })

  it('quotes the actual latest question even when the memory holds stored details', () => {
    const fallback = buildMemoryAwareHandoffFallback(memory(), FB_QUESTION)
    expect(fallback).not.toBeNull()
    expect(fallback).toContain('permanent ban')
    expect(fallback).not.toContain('Mashallah')
    expect(fallback).not.toContain('TikTok 1000 Likes')
  })

  it('quotes the actual latest question when there is no stored memory at all', () => {
    const fallback = buildMemoryAwareHandoffFallback(null, FB_QUESTION)
    expect(fallback).not.toBeNull()
    expect(fallback).toContain('permanent ban')
  })

  it('a bare-greeting latest inbound still uses the stored-memory details path', () => {
    const fallback = buildMemoryAwareHandoffFallback(memory(), 'salam')
    expect(fallback).not.toBeNull()
    expect(fallback).toContain('TikTok 1000 Likes x1000')
    expect(fallback).toContain('confirm kar dein')
  })

  it('a bare-greeting latest inbound still quotes the stored latest request when no details exist', () => {
    const fallback = buildMemoryAwareHandoffFallback(
      memory({
        summary: 'Latest request: mujhe TikTok likes chahiye, price bata dein',
      }),
      'hi',
    )
    expect(fallback).not.toBeNull()
    expect(fallback).toContain('mujhe TikTok likes chahiye, price bata dein')
  })

  it('an empty latest inbound falls back to the stored-memory path', () => {
    expect(buildMemoryAwareHandoffFallback(memory(), '')).toContain(
      'TikTok 1000 Likes x1000',
    )
    expect(buildMemoryAwareHandoffFallback(memory())).toContain(
      'TikTok 1000 Likes x1000',
    )
  })

  it('strips the "[Voice message]" marker off a transcribed latest inbound', () => {
    const fallback = buildMemoryAwareHandoffFallback(
      staleMemory(),
      '[Voice message] fb ki id permanent ban ho gai hai, recover ho sakti hai kia',
    )
    expect(fallback).not.toBeNull()
    expect(fallback).toContain('fb ki id permanent ban ho gai hai')
    expect(fallback).not.toContain('[Voice message]')
    expect(fallback).not.toContain('Mashallah')
  })
})

describe('buildConversationSummary (rule-based, no LLM)', () => {
  it('extracts service, quantity and price from the turns', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'mujhe TikTok 1000 Likes chahiye' },
      { role: 'assistant', content: 'TikTok 1000 Likes Rs 150 mein milega' },
    ]
    const summary = buildConversationSummary({
      messages,
      priceEntries: PRICE_ENTRIES,
    })
    expect(summary).toContain(
      'Details already given: TikTok 1000 Likes x1000 @ Rs 150',
    )
    expect(summary).toContain('Preferred language: hinglish')
    expect(summary).toContain('Latest request: mujhe TikTok 1000 Likes chahiye')
  })

  it('leaves the details out when nothing can be determined (no guessing)', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'hello' }]
    const summary = buildConversationSummary({
      messages,
      priceEntries: PRICE_ENTRIES,
    })
    expect(summary).not.toContain('Details already given')
    expect(summary).toContain('Preferred language: english')
  })

  it('records the open question from the latest user turn', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'mera order kab milega?' },
    ]
    const summary = buildConversationSummary({ messages })
    expect(summary).toContain('Open question: mera order kab milega?')
  })

  it('includes open orders and past deals', () => {
    const summary = buildConversationSummary({
      messages: [{ role: 'user', content: 'ok thanks' }],
      openOrders: [
        {
          id: 'o-1',
          service_name: 'TikTok 1000 Followers',
          status: 'payment_done',
          amountDueRs: 0,
        },
      ],
      pastOrders: [
        {
          id: 'o-0',
          service_name: 'TikTok 1000 Likes',
          quantity: 1,
          total_rs: 150,
          deliveredAt: '2026-12-05T10:00:00.000Z',
        },
      ],
    })
    expect(summary).toContain(
      'Open order: TikTok 1000 Followers — payment_done — amount due Rs 0',
    )
    expect(summary).toContain(
      'Past deal: TikTok 1000 Likes — Rs 150 (delivered 2026-12-05)',
    )
  })

  it('returns empty when there is nothing to remember', () => {
    expect(buildConversationSummary({ messages: [] })).toBe('')
  })
})

describe('refreshConversationMemory', () => {
  it('writes the summary with past deals and a fresh 24h expiry', async () => {
    const db = createFakeDb()
    db.setPastOrders([
      {
        id: 'o-0',
        service_name: 'TikTok 1000 Likes',
        quantity: 2,
        total_rs: 300,
        updated_at: '2026-12-05T10:00:00.000Z',
      },
    ])
    await refreshConversationMemory(db as never, {
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      messages: [
        { role: 'user', content: 'mujhe TikTok 1000 Likes chahiye' },
      ],
      openOrders: [],
      priceEntries: PRICE_ENTRIES,
    })
    const saved = await loadConversationMemory(db as never, 'conv-1')
    // Service + quantity come from the turn; no price was stated in
    // the turns, so no price is recorded (never guessed).
    expect(saved?.summary).toContain(
      'Details already given: TikTok 1000 Likes x1000',
    )
    expect(saved?.summary).not.toContain('@ Rs 150')
    expect(saved?.summary).toContain(
      'Past deal: TikTok 1000 Likes x2 — Rs 300 (delivered 2026-12-05)',
    )
  })

  it('carries the previous details line forward when the new turns are trivial', async () => {
    const db = createFakeDb()
    await saveConversationMemory(db as never, {
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      summary:
        'Latest request: mujhe TikTok 1000 Likes chahiye\nDetails already given: TikTok 1000 Likes x1000 @ Rs 150',
    })
    await refreshConversationMemory(db as never, {
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      messages: [{ role: 'user', content: 'ok thanks' }],
      openOrders: [],
      priceEntries: PRICE_ENTRIES,
    })
    const saved = await loadConversationMemory(db as never, 'conv-1')
    expect(saved?.summary).toContain(
      'Details already given: TikTok 1000 Likes x1000 @ Rs 150',
    )
  })

  it('skips the write when nothing can be determined', async () => {
    const db = createFakeDb()
    await refreshConversationMemory(db as never, {
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      messages: [],
      openOrders: [],
      priceEntries: [],
    })
    expect(db.memories.has('conv-1')).toBe(false)
  })

  it('never throws when the memory table is missing', async () => {
    const db = createFakeDb()
    db.setThrowOnRead(true)
    await expect(
      refreshConversationMemory(db as never, {
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        messages: [{ role: 'user', content: 'hi' }],
        openOrders: [],
        priceEntries: [],
      }),
    ).resolves.toBeUndefined()
  })
})
