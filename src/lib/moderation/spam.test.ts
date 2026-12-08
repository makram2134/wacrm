import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest'
import {
  matchesSpam,
  decideSpamAction,
  handleInboundSpamCheck,
  DEFAULT_SPAM_KEYWORDS,
  type SpamStore,
  type SpamEventRow,
} from './spam'

// In-memory fake store — no Supabase, no Meta.
function createFakeStore(overrides: Partial<SpamStore> = {}): SpamStore & {
  events: Map<string, SpamEventRow>
  blockedContacts: string[]
  keywords: string[] | null
  keywordCalls: number
} {
  const fake: SpamStore & {
    events: Map<string, SpamEventRow>
    blockedContacts: string[]
    keywords: string[] | null
    keywordCalls: number
  } = {
    events: new Map<string, SpamEventRow>(),
    blockedContacts: [] as string[],
    keywords: ['fuck', 'harami'] as string[] | null,
    keywordCalls: 0,
    async getActiveKeywords(): Promise<string[] | null> {
      fake.keywordCalls += 1
      return fake.keywords
    },
    async getEvent(_accountId: string, contactId: string) {
      return fake.events.get(contactId) ?? null
    },
    async recordEvent(
      _accountId: string,
      contactId: string,
      _conversationId: string,
      event: SpamEventRow,
    ) {
      fake.events.set(contactId, { ...event })
    },
    async setContactBlocked(_accountId: string, contactId: string) {
      fake.blockedContacts.push(contactId)
    },
    ...overrides,
  }
  return fake
}

const BASE = {
  accountId: 'account-1',
  contactId: 'contact-1',
  conversationId: 'conv-1',
  isBlocked: false,
}

describe('matchesSpam', () => {
  it('matches a whole word, case-insensitively', () => {
    expect(matchesSpam('You are a FUCK', ['fuck'])).toBe('fuck')
    expect(matchesSpam('fuck!', ['fuck'])).toBe('fuck')
    expect(matchesSpam('what the fuck?', ['fuck'])).toBe('fuck')
  })

  it('does not match a keyword buried inside another word (chia / hi)', () => {
    // The exact false-positive class from issue #409: "hi" inside "chia".
    expect(matchesSpam('chia seeds are nice', ['hi'])).toBeNull()
    expect(matchesSpam('this is historic', ['hi'])).toBeNull()
    expect(matchesSpam('say hi there', ['hi'])).toBe('hi')
  })

  it('does not substring-match abusive words inside innocent words', () => {
    expect(matchesSpam('the shitake mushrooms', ['shit'])).toBeNull()
    expect(matchesSpam('that is shit', ['shit'])).toBe('shit')
  })

  it('matches Roman Urdu keywords and returns the listed form', () => {
    expect(matchesSpam('tu harami hai', ['harami'])).toBe('harami')
    expect(matchesSpam('HARAMI!', ['harami'])).toBe('harami')
  })

  it('returns null for empty text or empty keywords', () => {
    expect(matchesSpam('', ['fuck'])).toBeNull()
    expect(matchesSpam('fuck', [])).toBeNull()
    expect(matchesSpam('hello', ['fuck'])).toBeNull()
  })

  it('treats keyword metacharacters as literals', () => {
    expect(matchesSpam('say (hi)', ['(hi)'])).toBe('(hi)')
    expect(matchesSpam('say hi', ['(hi)'])).toBeNull()
  })

  it('uses the conservative defaults (8-12 clearly abusive words only)', () => {
    expect(DEFAULT_SPAM_KEYWORDS.length).toBeGreaterThanOrEqual(8)
    expect(DEFAULT_SPAM_KEYWORDS.length).toBeLessThanOrEqual(12)
    expect(DEFAULT_SPAM_KEYWORDS).toContain('fuck')
    expect(DEFAULT_SPAM_KEYWORDS).toContain('harami')
  })
})

describe('decideSpamAction', () => {
  it('warns on offence 1 and blocks on offence 2+', () => {
    expect(decideSpamAction(1)).toBe('warn')
    expect(decideSpamAction(2)).toBe('block')
    expect(decideSpamAction(5)).toBe('block')
  })
})

describe('handleInboundSpamCheck', () => {
  let store: ReturnType<typeof createFakeStore>
  let sendWarning: Mock<(text: string) => Promise<void>>
  let blockContact: Mock<() => Promise<boolean>>

  beforeEach(() => {
    store = createFakeStore()
    sendWarning = vi.fn(async () => {})
    blockContact = vi.fn(async () => true)
  })

  const run = (text: string, extra: Record<string, unknown> = {}) =>
    handleInboundSpamCheck({
      store,
      ...BASE,
      text,
      sendWarning,
      blockContact,
      ...extra,
    })

  it('skips clean messages with no side effects', async () => {
    const result = await run('hello, what are your prices?')
    expect(result.action).toBe('skipped')
    expect(sendWarning).not.toHaveBeenCalled()
    expect(blockContact).not.toHaveBeenCalled()
    expect(store.events.size).toBe(0)
  })

  it('warns on first offence and records the event (warn-on-first-offence)', async () => {
    const result = await run('you are a fuck')
    expect(result).toEqual({
      action: 'warned',
      offenceCount: 1,
      matchedKeyword: 'fuck',
    })
    expect(sendWarning).toHaveBeenCalledTimes(1)
    expect(blockContact).not.toHaveBeenCalled()
    const event = store.events.get('contact-1')
    expect(event?.offence_count).toBe(1)
    expect(event?.warned_at).not.toBeNull()
    expect(event?.blocked_at).toBeNull()
    expect(event?.matched_keyword).toBe('fuck')
  })

  it('blocks on second offence (Meta mocked) and sets the local flag only then', async () => {
    store.events.set('contact-1', {
      offence_count: 1,
      warned_at: '2026-12-08T00:00:00.000Z',
      blocked_at: null,
      matched_keyword: 'fuck',
    })
    const result = await run('harami sala')
    expect(result).toEqual({
      action: 'blocked',
      offenceCount: 2,
      matchedKeyword: 'harami',
    })
    expect(sendWarning).not.toHaveBeenCalled()
    expect(blockContact).toHaveBeenCalledTimes(1)
    expect(store.blockedContacts).toContain('contact-1')
    const event = store.events.get('contact-1')
    expect(event?.offence_count).toBe(2)
    expect(event?.blocked_at).not.toBeNull()
    expect(event?.warned_at).toBe('2026-12-08T00:00:00.000Z')
  })

  it('never blocks without a warning: a failed warning send records nothing', async () => {
    sendWarning.mockRejectedValueOnce(new Error('Meta 500'))
    const first = await run('you are a fuck')
    expect(first.action).toBe('skipped')
    expect(store.events.size).toBe(0)
    expect(blockContact).not.toHaveBeenCalled()

    // Next offence retries the warning instead of jumping to a block.
    const second = await run('you are a fuck')
    expect(second.action).toBe('warned')
    expect(blockContact).not.toHaveBeenCalled()
  })

  it('skips already-blocked contacts without touching keywords or Meta', async () => {
    const result = await run('you are a fuck', { isBlocked: true })
    expect(result).toEqual({ action: 'skipped', reason: 'already_blocked' })
    expect(store.keywordCalls).toBe(0)
    expect(sendWarning).not.toHaveBeenCalled()
    expect(blockContact).not.toHaveBeenCalled()
  })

  it('skips empty / non-text input', async () => {
    expect(await run('')).toEqual({ action: 'skipped', reason: 'not_text' })
    expect(await run('   ')).toEqual({ action: 'skipped', reason: 'not_text' })
    expect(store.keywordCalls).toBe(0)
  })

  it('fails open when the keyword lookup errors', async () => {
    store.keywords = null
    const result = await run('you are a fuck')
    expect(result).toEqual({ action: 'skipped', reason: 'store_error' })
    expect(sendWarning).not.toHaveBeenCalled()
    expect(blockContact).not.toHaveBeenCalled()
  })

  it('falls back to the built-in defaults when the account configured none', async () => {
    store.keywords = []
    const result = await run('motherfucker')
    expect(result.action).toBe('warned')
    expect(sendWarning).toHaveBeenCalledTimes(1)
  })

  it('does not warn or block on a chia-style false positive', async () => {
    // Keyword "hi" must not fire on "chia" — the issue #409 class.
    store.keywords = ['hi']
    const result = await run('chia seeds are nice')
    expect(result.action).toBe('skipped')
    expect(store.events.size).toBe(0)
    expect(sendWarning).not.toHaveBeenCalled()
    // ...but the same keyword still fires on a real whole-word "hi".
    const hit = await run('say hi there')
    expect(hit.action).toBe('warned')
  })

  it('does not set the local blocked flag when Meta refuses the block', async () => {
    store.events.set('contact-1', {
      offence_count: 1,
      warned_at: '2026-12-08T00:00:00.000Z',
      blocked_at: null,
      matched_keyword: 'fuck',
    })
    blockContact.mockResolvedValueOnce(false)
    const result = await run('fuck off')
    expect(result.action).toBe('block_failed')
    expect(store.blockedContacts).not.toContain('contact-1')
    // Offence is still counted, warning is not re-sent.
    expect(store.events.get('contact-1')?.offence_count).toBe(2)
    expect(store.events.get('contact-1')?.blocked_at).toBeNull()
    expect(sendWarning).not.toHaveBeenCalled()
  })

  it('counts a third offence as a block retry, not a re-warn', async () => {
    store.events.set('contact-1', {
      offence_count: 2,
      warned_at: '2026-12-08T00:00:00.000Z',
      blocked_at: null,
      matched_keyword: 'fuck',
    })
    const result = await run('fuck you')
    expect(result.action).toBe('blocked')
    expect(result).toMatchObject({ offenceCount: 3 })
    expect(sendWarning).not.toHaveBeenCalled()
    expect(blockContact).toHaveBeenCalledTimes(1)
  })

  it('uses account-configured keywords instead of the defaults', async () => {
    store.keywords = ['nastyword']
    const result = await run('you are a fuck')
    expect(result.action).toBe('skipped')
    const hit = await run('such a nastyword')
    expect(hit.action).toBe('warned')
  })
})
