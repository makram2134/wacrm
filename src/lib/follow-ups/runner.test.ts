import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  runFollowUps,
  scheduleNewFollowUps,
  processDueFollowUps,
  isAiOnForConversation,
  type FollowUpsDb,
  type FollowUpRow,
  type ConversationCandidate,
  type CustomerMessage,
} from './runner'
import { FALLBACK_PRICES } from '@/lib/store-prices'

const NOW = Date.parse('2026-12-08T14:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()

function conv(over: Partial<ConversationCandidate> = {}): ConversationCandidate {
  return {
    id: 'conv-1',
    account_id: 'acct-1',
    contact_id: 'contact-1',
    ai_autoreply_disabled: false,
    ai_autoreply_override: false,
    assigned_agent_id: null,
    last_message_at: iso(NOW - 60 * 60 * 1000),
    ...over,
  }
}

function followUp(over: Partial<FollowUpRow> = {}): FollowUpRow {
  return {
    id: 'fu-1',
    account_id: 'acct-1',
    conversation_id: 'conv-1',
    contact_id: 'contact-1',
    service_name: 'TikTok 1000 Likes',
    scheduled_for: iso(NOW - 60 * 1000),
    status: 'pending',
    sent_at: null,
    created_at: iso(NOW - 24 * 60 * 60 * 1000),
    ...over,
  }
}

/** Fake DB port — every method a vi.fn so tests assert the calls. */
function fakeDb(over: Partial<FollowUpsDb> = {}): FollowUpsDb {
  return {
    listRecentConversations: vi.fn().mockResolvedValue([]),
    getLatestCustomerMessage: vi.fn().mockResolvedValue(null),
    getLatestInboundAt: vi.fn().mockResolvedValue(null),
    getContact: vi.fn().mockResolvedValue({ is_blocked: false }),
    getAiConfig: vi.fn().mockResolvedValue({ is_active: true, auto_reply_enabled: true }),
    getAccountOwnerUserId: vi.fn().mockResolvedValue('owner-1'),
    hasOrderDeal: vi.fn().mockResolvedValue(false),
    hasActiveOrder: vi.fn().mockResolvedValue(false),
    getLatestFollowUp: vi.fn().mockResolvedValue(null),
    hasPendingFollowUp: vi.fn().mockResolvedValue(false),
    insertFollowUp: vi.fn().mockResolvedValue({ id: 'fu-new' }),
    listAbandonedOrders: vi.fn().mockResolvedValue([]),
    listRecentlyDelivered: vi.fn().mockResolvedValue([]),
    listDueFollowUps: vi.fn().mockResolvedValue([]),
    getFollowUp: vi.fn().mockResolvedValue(null),
    getConversationFlags: vi.fn().mockResolvedValue({
      ai_autoreply_disabled: false,
      ai_autoreply_override: false,
      assigned_agent_id: null,
    }),
    updateFollowUp: vi.fn().mockResolvedValue(undefined),
    ...over,
  }
}

const priceMessage = (createdAt: number): CustomerMessage => ({
  id: 'msg-1',
  content_text: 'TikTok 1K Likes ki price kya hai?',
  created_at: iso(createdAt),
})

describe('isAiOnForConversation', () => {
  const flags = { ai_autoreply_disabled: false, ai_autoreply_override: false, assigned_agent_id: null }
  it('is on when account auto-reply is on and the chat is unpaused, unassigned', () => {
    expect(isAiOnForConversation({ is_active: true, auto_reply_enabled: true }, flags)).toBe(true)
  })
  it('is off when the account master switch is off', () => {
    expect(isAiOnForConversation({ is_active: false, auto_reply_enabled: true }, flags)).toBe(false)
  })
  it('is off when account auto-reply is disabled', () => {
    expect(isAiOnForConversation({ is_active: true, auto_reply_enabled: false }, flags)).toBe(false)
  })
  it('is off when there is no ai_config row', () => {
    expect(isAiOnForConversation(null, flags)).toBe(false)
  })
  it('is off when the chat is paused', () => {
    expect(
      isAiOnForConversation({ is_active: true, auto_reply_enabled: true }, { ...flags, ai_autoreply_disabled: true }),
    ).toBe(false)
  })
  it('is on when pinned on even with a human assigned', () => {
    expect(
      isAiOnForConversation(
        { is_active: true, auto_reply_enabled: true },
        { ...flags, ai_autoreply_override: true, assigned_agent_id: 'agent-1' },
      ),
    ).toBe(true)
  })
  it('is off when a human owns the thread and it is not pinned on', () => {
    expect(
      isAiOnForConversation({ is_active: true, auto_reply_enabled: true }, { ...flags, assigned_agent_id: 'agent-1' }),
    ).toBe(false)
  })
})

describe('scheduleNewFollowUps', () => {
  let db: FollowUpsDb

  beforeEach(() => {
    db = fakeDb({
      listRecentConversations: vi.fn().mockResolvedValue([conv()]),
      getLatestCustomerMessage: vi.fn().mockResolvedValue(priceMessage(NOW - 60 * 60 * 1000)),
    })
  })

  it('schedules one follow-up 24h after the price question', async () => {
    const out = await scheduleNewFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(1)
    expect(db.insertFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({
        conversation_id: 'conv-1',
        service_name: 'TikTok 1000 Likes',
        trigger_message_id: 'msg-1',
        scheduled_for: iso(NOW - 60 * 60 * 1000 + 24 * 60 * 60 * 1000),
      }),
    )
  })

  it('skips when the latest message is not a price question', async () => {
    vi.mocked(db.getLatestCustomerMessage).mockResolvedValue({
      id: 'msg-2',
      content_text: 'hello, thanks',
      created_at: iso(NOW - 60 * 60 * 1000),
    })
    const out = await scheduleNewFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(0)
    expect(out.skippedReasons.not_price_question).toBe(1)
    expect(db.insertFollowUp).not.toHaveBeenCalled()
  })

  it('skips a blocked contact', async () => {
    vi.mocked(db.getContact).mockResolvedValue({ is_blocked: true })
    const out = await scheduleNewFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(0)
    expect(out.skippedReasons.blocked).toBe(1)
  })

  it('skips an AI-off chat', async () => {
    vi.mocked(db.getConversationFlags)
    db.listRecentConversations = vi.fn().mockResolvedValue([conv({ ai_autoreply_disabled: true })])
    const out = await scheduleNewFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(0)
    expect(out.skippedReasons.ai_off).toBe(1)
  })

  it('skips when the conversation already has an order (deals)', async () => {
    vi.mocked(db.hasOrderDeal).mockResolvedValue(true)
    const out = await scheduleNewFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(0)
    expect(out.skippedReasons.has_order).toBe(1)
  })

  it('skips when the orders table reports an active order', async () => {
    vi.mocked(db.hasActiveOrder).mockResolvedValue(true)
    const out = await scheduleNewFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(0)
    expect(out.skippedReasons.has_order).toBe(1)
  })

  it('skips when a follow-up was already sent inside 7 days', async () => {
    vi.mocked(db.getLatestFollowUp).mockResolvedValue(
      followUp({ status: 'sent', sent_at: iso(NOW - 2 * 24 * 60 * 60 * 1000) }),
    )
    const out = await scheduleNewFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(0)
    expect(out.skippedReasons.reminded_recently).toBe(1)
  })

  it('schedules again when the last reminder is older than 7 days', async () => {
    vi.mocked(db.getLatestFollowUp).mockResolvedValue(
      followUp({ status: 'sent', sent_at: iso(NOW - 8 * 24 * 60 * 60 * 1000) }),
    )
    const out = await scheduleNewFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(1)
  })

  it('skips when a pending follow-up already exists', async () => {
    vi.mocked(db.hasPendingFollowUp).mockResolvedValue(true)
    const out = await scheduleNewFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(0)
    expect(out.skippedReasons.already_pending).toBe(1)
  })

  it('treats a lost insert race as already-pending, not a crash', async () => {
    vi.mocked(db.insertFollowUp).mockResolvedValue(null)
    const out = await scheduleNewFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(0)
    expect(out.skippedReasons.already_pending).toBe(1)
  })

  it('ignores a price question older than 48h', async () => {
    vi.mocked(db.getLatestCustomerMessage).mockResolvedValue(priceMessage(NOW - 49 * 60 * 60 * 1000))
    const out = await scheduleNewFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(0)
    expect(db.insertFollowUp).not.toHaveBeenCalled()
  })
})

describe('processDueFollowUps', () => {
  const sender = vi.fn().mockResolvedValue({ whatsapp_message_id: 'wamid-1' })

  beforeEach(() => {
    sender.mockClear()
  })

  function dueDb(over: Partial<FollowUpsDb> = {}): FollowUpsDb {
    return fakeDb({
      listDueFollowUps: vi.fn().mockResolvedValue([followUp()]),
      getLatestInboundAt: vi.fn().mockResolvedValue(iso(NOW - 60 * 60 * 1000)),
      ...over,
    })
  }

  it('sends inside the 24h window and marks sent', async () => {
    const db = dueDb()
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.sent).toBe(1)
    expect(sender).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        text: expect.stringContaining('TikTok 1000 Likes'),
      }),
    )
    expect(db.updateFollowUp).toHaveBeenCalledWith('fu-1', { status: 'sent', sent_at: iso(NOW) })
  })

  it('queues — never sends — when the window has expired', async () => {
    const db = dueDb({
      getLatestInboundAt: vi.fn().mockResolvedValue(iso(NOW - 25 * 60 * 60 * 1000)),
    })
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.queued).toBe(1)
    expect(out.sent).toBe(0)
    expect(sender).not.toHaveBeenCalled()
    expect(db.updateFollowUp).toHaveBeenCalledWith('fu-1', { status: 'queued' })
  })

  it('skips (not sends, not queues) when the contact was blocked since scheduling', async () => {
    const db = dueDb({ getContact: vi.fn().mockResolvedValue({ is_blocked: true }) })
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.skipped).toBe(1)
    expect(out.skippedReasons.blocked).toBe(1)
    expect(sender).not.toHaveBeenCalled()
    expect(db.updateFollowUp).toHaveBeenCalledWith('fu-1', { status: 'skipped' })
  })

  it('skips when an order was placed since scheduling', async () => {
    const db = dueDb({ hasOrderDeal: vi.fn().mockResolvedValue(true) })
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.skippedReasons.has_order).toBe(1)
    expect(sender).not.toHaveBeenCalled()
  })

  it('skips when AI was turned off since scheduling', async () => {
    const db = dueDb({ getAiConfig: vi.fn().mockResolvedValue({ is_active: false, auto_reply_enabled: true }) })
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.skippedReasons.ai_off).toBe(1)
    expect(sender).not.toHaveBeenCalled()
  })

  it('sends an upsell row with its prepared text even though an order exists', async () => {
    const db = dueDb({
      hasOrderDeal: vi.fn().mockResolvedValue(true),
      listDueFollowUps: vi.fn().mockResolvedValue([
        followUp({
          kind: 'upsell_after_delivery',
          message_text: 'Shukriya! Aap ka TikTok 1000 Likes deliver ho gaya.',
        }),
      ]),
    })
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.sent).toBe(1)
    expect(out.skippedReasons.has_order).toBeUndefined()
    expect(sender).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Shukriya! Aap ka TikTok 1000 Likes deliver ho gaya.',
      }),
    )
  })

  it('sends an abandoned-order row with its prepared text even though an order exists', async () => {
    const db = dueDb({
      hasActiveOrder: vi.fn().mockResolvedValue(true),
      listDueFollowUps: vi.fn().mockResolvedValue([
        followUp({
          kind: 'abandoned_order',
          message_text: 'Salam! Payment abhi pending hai.',
        }),
      ]),
    })
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.sent).toBe(1)
    expect(out.skippedReasons.has_order).toBeUndefined()
    expect(sender).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Salam! Payment abhi pending hai.' }),
    )
  })

  it('still skips a sales row when the contact is blocked', async () => {
    const db = dueDb({
      getContact: vi.fn().mockResolvedValue({ is_blocked: true }),
      listDueFollowUps: vi.fn().mockResolvedValue([
        followUp({ kind: 'abandoned_order', message_text: 'Salam! Payment pending.' }),
      ]),
    })
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.sent).toBe(0)
    expect(out.skippedReasons.blocked).toBe(1)
    expect(sender).not.toHaveBeenCalled()
  })

  it('still skips a sales row when AI is off', async () => {
    const db = dueDb({
      getAiConfig: vi.fn().mockResolvedValue({ is_active: false, auto_reply_enabled: true }),
      listDueFollowUps: vi.fn().mockResolvedValue([
        followUp({ kind: 'upsell_after_delivery', message_text: 'Shukriya!' }),
      ]),
    })
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.sent).toBe(0)
    expect(out.skippedReasons.ai_off).toBe(1)
    expect(sender).not.toHaveBeenCalled()
  })

  it('leaves the row pending when the send throws (retry next tick)', async () => {
    const db = dueDb()
    sender.mockRejectedValueOnce(new Error('Meta 500'))
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.sent).toBe(0)
    expect(out.skippedReasons.send_error).toBe(1)
    expect(db.updateFollowUp).not.toHaveBeenCalled()
  })
})

describe('runFollowUps', () => {
  it('combines scheduling + due processing into one summary', async () => {
    const db = fakeDb({
      listRecentConversations: vi.fn().mockResolvedValue([conv()]),
      getLatestCustomerMessage: vi.fn().mockResolvedValue(priceMessage(NOW - 60 * 60 * 1000)),
      listDueFollowUps: vi.fn().mockResolvedValue([]),
    })
    const sender = vi.fn()
    const out = await runFollowUps(db, FALLBACK_PRICES, sender, NOW)
    expect(out).toEqual(
      expect.objectContaining({ scheduled: 1, sent: 0, queued: 0, skipped: 0 }),
    )
  })
})
