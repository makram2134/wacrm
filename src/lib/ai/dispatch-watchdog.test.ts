import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  runDispatchWatchdog,
  type DispatchWatchdogDb,
  type KeywordFallbackFn,
  type WatchdogConversation,
  type WatchdogInboundMessage,
} from './dispatch-watchdog'

// NOTE: tests inject a fake keyword fallback through deps instead
// of calling the real one (which would send via Meta). The real
// module (./keyword-fallback, built by a parallel worker) is
// imported statically by the watchdog; the integration contract
// that matters here — the fallback receives the Meta wamid as
// `inboundMessageId`, not the messages.id UUID — is asserted in
// the fallback test below.

const NOW = new Date('2026-12-10T05:00:00.000Z') // 10:00 PKT
const iso = (minutesAgo: number) =>
  new Date(NOW.getTime() - minutesAgo * 60_000).toISOString()

type StoredMessage = WatchdogInboundMessage & { sender_type: string }

function conv(overrides: Partial<WatchdogConversation> = {}): WatchdogConversation {
  return {
    id: 'conv-1',
    account_id: 'acct-1',
    contact_id: 'contact-1',
    user_id: 'owner-1',
    ai_autoreply_disabled: false,
    ai_autoreply_override: true,
    ...overrides,
  }
}

function inbound(
  overrides: Partial<StoredMessage> = {},
): StoredMessage {
  return {
    id: 'msg-1',
    conversation_id: 'conv-1',
    content_text: 'TikTok followers or like',
    content_type: 'text',
    message_id: 'wamid-1',
    created_at: iso(30),
    sender_type: 'customer',
    ...overrides,
  }
}

/** In-memory fake of the watchdog's DB port. */
class FakeDb implements DispatchWatchdogDb {
  messages: StoredMessage[] = []
  conversations = new Map<string, WatchdogConversation>()
  usageRows: { conversation_id: string; created_at: string }[] = []
  dispatchAttempts = new Set<string>()
  watchdogAttempts = new Map<string, number>()
  recordAttemptFails = false
  /** On this Nth hasReplyAfter call, a bot reply appears first
   *  (simulates a reply landing mid-pass, for the race guard). */
  injectReplyOnHasReplyAfterCall: number | null = null
  private hasReplyAfterCalls = 0

  async listRecentCustomerMessages(sinceIso: string, limit: number) {
    return this.messages
      .filter((m) => m.sender_type === 'customer' && m.created_at >= sinceIso)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit)
  }

  async getConversation(conversationId: string) {
    return this.conversations.get(conversationId) ?? null
  }

  async hasReplyAfter(conversationId: string, afterIso: string) {
    this.hasReplyAfterCalls += 1
    if (
      this.injectReplyOnHasReplyAfterCall !== null &&
      this.hasReplyAfterCalls === this.injectReplyOnHasReplyAfterCall
    ) {
      this.messages.push({
        ...inbound({
          id: 'msg-bot-late',
          sender_type: 'bot',
          content_text: 'late reply',
          created_at: iso(1),
        }),
      })
    }
    return this.messages.some(
      (m) =>
        m.conversation_id === conversationId &&
        (m.sender_type === 'bot' || m.sender_type === 'agent') &&
        m.created_at > afterIso,
    )
  }

  async hasAutoReplyUsageAfter(conversationId: string, afterIso: string) {
    return this.usageRows.some(
      (u) => u.conversation_id === conversationId && u.created_at > afterIso,
    )
  }

  async hasDispatchAttempt(messageId: string) {
    return this.dispatchAttempts.has(messageId)
  }

  async countWatchdogAttempts(messageId: string) {
    return this.watchdogAttempts.get(messageId) ?? 0
  }

  async recordWatchdogAttempt(input: {
    accountId: string
    messageId: string
    conversationId: string
    metaMessageId: string | null
  }) {
    if (this.recordAttemptFails) return false
    this.watchdogAttempts.set(
      input.messageId,
      (this.watchdogAttempts.get(input.messageId) ?? 0) + 1,
    )
    return true
  }
}

function setup(db: FakeDb, dispatchImpl?: (args: unknown) => Promise<void>) {
  const dispatch = vi.fn(
    dispatchImpl ??
      (async () => {
        // Simulate a successful re-dispatch: a bot reply appears.
        db.messages.push({
          ...inbound({
            id: 'msg-bot-reply',
            sender_type: 'bot',
            content_text: 'AI reply',
            created_at: iso(1),
          }),
        })
      }),
  )
  const fallback = vi.fn<KeywordFallbackFn>().mockResolvedValue('skipped')
  return { dispatch, fallback }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('runDispatchWatchdog', () => {
  it('re-dispatches a stuck message once and records the attempt', async () => {
    const db = new FakeDb()
    db.messages.push(inbound())
    db.conversations.set('conv-1', conv())
    const { dispatch, fallback } = setup(db)

    const summary = await runDispatchWatchdog(db, {
      dispatch: dispatch as never,
      sendKeywordFallback: fallback as never,
      fallbackDb: {} as never,
      now: () => NOW,
    })

    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith({
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      configOwnerUserId: 'owner-1',
      inboundMessageId: 'wamid-1',
    })
    expect(db.watchdogAttempts.get('msg-1')).toBe(1)
    expect(fallback).not.toHaveBeenCalled()
    expect(summary).toEqual({
      checked: 1,
      redispatched: 1,
      fallbackSent: 0,
      skipped: 0,
    })
  })

  it('never re-dispatches a message the owner already answered', async () => {
    const db = new FakeDb()
    db.messages.push(inbound())
    db.messages.push(
      inbound({
        id: 'msg-owner',
        sender_type: 'agent',
        content_text: 'owner reply',
        created_at: iso(10),
      }),
    )
    db.conversations.set('conv-1', conv())
    const { dispatch, fallback } = setup(db)

    const summary = await runDispatchWatchdog(db, {
      dispatch: dispatch as never,
      sendKeywordFallback: fallback as never,
      fallbackDb: {} as never,
      now: () => NOW,
    })

    expect(dispatch).not.toHaveBeenCalled()
    expect(fallback).not.toHaveBeenCalled()
    expect(summary.checked).toBe(1)
    expect(summary.redispatched).toBe(0)
    expect(summary.skipped).toBe(1)
  })

  it('never re-dispatches a message the AI already replied to', async () => {
    const db = new FakeDb()
    db.messages.push(inbound())
    db.messages.push(
      inbound({
        id: 'msg-bot',
        sender_type: 'bot',
        content_text: 'AI reply',
        created_at: iso(10),
      }),
    )
    db.conversations.set('conv-1', conv())
    const { dispatch } = setup(db)

    const summary = await runDispatchWatchdog(db, {
      dispatch: dispatch as never,
      now: () => NOW,
    })

    expect(dispatch).not.toHaveBeenCalled()
    expect(summary.redispatched).toBe(0)
    expect(summary.skipped).toBe(1)
  })

  it('refuses a third watchdog attempt', async () => {
    const db = new FakeDb()
    db.messages.push(inbound())
    db.conversations.set('conv-1', conv())
    db.watchdogAttempts.set('msg-1', 2)
    const { dispatch } = setup(db)

    const summary = await runDispatchWatchdog(db, {
      dispatch: dispatch as never,
      now: () => NOW,
    })

    expect(dispatch).not.toHaveBeenCalled()
    expect(db.watchdogAttempts.get('msg-1')).toBe(2)
    expect(summary.redispatched).toBe(0)
    expect(summary.skipped).toBe(1)
  })

  it('allows a second watchdog attempt after exactly one prior attempt', async () => {
    const db = new FakeDb()
    db.messages.push(inbound())
    db.conversations.set('conv-1', conv())
    db.watchdogAttempts.set('msg-1', 1)
    const { dispatch } = setup(db)

    const summary = await runDispatchWatchdog(db, {
      dispatch: dispatch as never,
      now: () => NOW,
    })

    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(db.watchdogAttempts.get('msg-1')).toBe(2)
    expect(summary.redispatched).toBe(1)
  })

  it('calls the keyword fallback when the re-dispatch yields no reply', async () => {
    const db = new FakeDb()
    db.messages.push(inbound())
    db.conversations.set('conv-1', conv())
    // Dispatch runs but produces no bot message.
    const { dispatch, fallback } = setup(db, async () => {})
    fallback.mockResolvedValue('sent')

    const summary = await runDispatchWatchdog(db, {
      dispatch: dispatch as never,
      sendKeywordFallback: fallback as never,
      fallbackDb: {} as never,
      now: () => NOW,
    })

    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(fallback).toHaveBeenCalledTimes(1)
    expect(fallback).toHaveBeenCalledWith(expect.anything(), {
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      userId: 'owner-1',
      // The Meta wamid — NOT the messages.id UUID: the fallback
      // compares it against the wamid of the latest customer
      // message, and a UUID would always read as "not latest".
      inboundMessageId: 'wamid-1',
      inboundText: 'TikTok followers or like',
      inboundCreatedAt: iso(30),
    })
    expect(summary).toEqual({
      checked: 1,
      redispatched: 1,
      fallbackSent: 1,
      skipped: 0,
    })
  })

  it('never double-sends when a reply lands between scan and dispatch', async () => {
    const db = new FakeDb()
    db.messages.push(inbound())
    db.conversations.set('conv-1', conv())
    // 1st hasReplyAfter = scan check, 2nd = race guard just before
    // dispatch. The reply appears on the 2nd call.
    db.injectReplyOnHasReplyAfterCall = 2
    const { dispatch } = setup(db)

    const summary = await runDispatchWatchdog(db, {
      dispatch: dispatch as never,
      now: () => NOW,
    })

    expect(dispatch).not.toHaveBeenCalled()
    expect(db.watchdogAttempts.get('msg-1') ?? 0).toBe(0)
    expect(summary.redispatched).toBe(0)
    expect(summary.skipped).toBe(1)
  })

  it('skips a message carrying a dispatch-attempt marker', async () => {
    const db = new FakeDb()
    db.messages.push(inbound())
    db.conversations.set('conv-1', conv())
    db.dispatchAttempts.add('msg-1')
    const { dispatch } = setup(db)

    const summary = await runDispatchWatchdog(db, {
      dispatch: dispatch as never,
      now: () => NOW,
    })

    expect(dispatch).not.toHaveBeenCalled()
    expect(summary.skipped).toBe(1)
  })

  it('skips a message with an auto_reply usage row after it', async () => {
    const db = new FakeDb()
    db.messages.push(inbound())
    db.conversations.set('conv-1', conv())
    db.usageRows.push({ conversation_id: 'conv-1', created_at: iso(20) })
    const { dispatch } = setup(db)

    const summary = await runDispatchWatchdog(db, {
      dispatch: dispatch as never,
      now: () => NOW,
    })

    expect(dispatch).not.toHaveBeenCalled()
    expect(summary.skipped).toBe(1)
  })

  it('skips AI-disabled conversations (dispatch gates are the backstop)', async () => {
    const db = new FakeDb()
    db.messages.push(inbound())
    db.conversations.set('conv-1', conv({ ai_autoreply_disabled: true }))
    const { dispatch } = setup(db)

    const summary = await runDispatchWatchdog(db, {
      dispatch: dispatch as never,
      now: () => NOW,
    })

    expect(dispatch).not.toHaveBeenCalled()
    expect(summary.skipped).toBe(1)
  })

  it('ignores messages outside the 2h window and younger than 5 min', async () => {
    const db = new FakeDb()
    db.messages.push(inbound({ id: 'msg-old', created_at: iso(121) }))
    db.messages.push(
      inbound({ id: 'msg-fresh', conversation_id: 'conv-2', created_at: iso(2) }),
    )
    db.conversations.set('conv-1', conv())
    db.conversations.set('conv-2', conv({ id: 'conv-2' }))
    const { dispatch } = setup(db)

    const summary = await runDispatchWatchdog(db, {
      dispatch: dispatch as never,
      now: () => NOW,
    })

    expect(dispatch).not.toHaveBeenCalled()
    expect(summary.checked).toBe(0)
  })

  it('re-dispatches only the latest message of a burst, once', async () => {
    const db = new FakeDb()
    db.messages.push(inbound({ id: 'msg-first', created_at: iso(40) }))
    db.messages.push(inbound({ id: 'msg-latest', created_at: iso(30) }))
    db.conversations.set('conv-1', conv())
    const { dispatch } = setup(db)

    const summary = await runDispatchWatchdog(db, {
      dispatch: dispatch as never,
      now: () => NOW,
    })

    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ inboundMessageId: 'wamid-1' }),
    )
    expect(db.watchdogAttempts.get('msg-latest')).toBe(1)
    expect(db.watchdogAttempts.get('msg-first') ?? 0).toBe(0)
    expect(summary.checked).toBe(1)
    expect(summary.redispatched).toBe(1)
  })

  it('skips the dispatch when the attempt marker cannot be recorded', async () => {
    const db = new FakeDb()
    db.messages.push(inbound())
    db.conversations.set('conv-1', conv())
    db.recordAttemptFails = true
    const { dispatch } = setup(db)

    const summary = await runDispatchWatchdog(db, {
      dispatch: dispatch as never,
      now: () => NOW,
    })

    expect(dispatch).not.toHaveBeenCalled()
    expect(summary.redispatched).toBe(0)
    expect(summary.skipped).toBe(1)
  })
})
