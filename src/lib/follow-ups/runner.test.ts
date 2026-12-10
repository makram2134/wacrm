import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  runFollowUps,
  scheduleNewFollowUps,
  scheduleSmartSequences,
  processDueFollowUps,
  isAiOnForConversation,
  hasOrder,
  mapWithConcurrency,
  type FollowUpsDb,
  type FollowUpRow,
  type ConversationCandidate,
  type ConversationMessage,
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
    // Scheduled 30 min ago — after the last inbound (1h ago) in the
    // due-processing fixtures, so stop-on-reply does not cancel it.
    created_at: iso(NOW - 30 * 60 * 1000),
    ...over,
  }
}

/** Fake DB port — every method a vi.fn so tests assert the calls. */
function fakeDb(over: Partial<FollowUpsDb> = {}): FollowUpsDb {
  return {
    listRecentConversations: vi.fn().mockResolvedValue([]),
    getLatestCustomerMessage: vi.fn().mockResolvedValue(null),
    getLatestMessage: vi.fn().mockResolvedValue(null),
    listRecentMessages: vi.fn().mockResolvedValue([]),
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

describe('scheduleSmartSequences', () => {
  const detailsMessage = (createdAt: number): ConversationMessage => ({
    id: 'msg-out-1',
    sender_type: 'business',
    content_text: 'TikTok 1000 Likes — Rs 150. Order karne ke liye reply karein!',
    created_at: iso(createdAt),
  })
  const busyMessage = (createdAt: number, text = 'main thoda busy hoon'): ConversationMessage => ({
    id: 'msg-in-1',
    sender_type: 'customer',
    content_text: text,
    created_at: iso(createdAt),
  })
  const serviceContext = (createdAt: number): ConversationMessage[] => [
    {
      id: 'msg-in-0',
      sender_type: 'customer',
      content_text: 'TikTok 1K Likes ki price kya hai?',
      created_at: iso(createdAt),
    },
  ]

  function seqDb(over: Partial<FollowUpsDb> = {}): FollowUpsDb {
    return fakeDb({
      listRecentConversations: vi.fn().mockResolvedValue([conv()]),
      ...over,
    })
  }

  it('schedules step 1 of the silent sequence 10 min after details were sent', async () => {
    const db = seqDb({
      getLatestMessage: vi.fn().mockResolvedValue(detailsMessage(NOW - 5 * 60 * 1000)),
    })
    const out = await scheduleSmartSequences(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(1)
    expect(db.insertFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({
        conversation_id: 'conv-1',
        service_name: 'TikTok 1000 Likes',
        trigger_message_id: 'msg-out-1',
        scheduled_for: iso(NOW - 5 * 60 * 1000 + 10 * 60 * 1000),
        kind: 'silent_after_details',
        step: 1,
        message_text: expect.stringContaining('complete details share kar di hain'),
      }),
    )
  })

  it('schedules step 1 of the busy sequence 6h after the promise', async () => {
    const db = seqDb({
      getLatestMessage: vi.fn().mockResolvedValue(busyMessage(NOW - 30 * 60 * 1000, 'main payment karta hoon')),
      listRecentMessages: vi.fn().mockResolvedValue(serviceContext(NOW - 60 * 60 * 1000)),
    })
    const out = await scheduleSmartSequences(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(1)
    expect(db.insertFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'busy_payment_pending',
        step: 1,
        scheduled_for: iso(NOW - 30 * 60 * 1000 + 6 * 60 * 60 * 1000),
        message_text: expect.stringContaining('koi jaldi nahi'),
      }),
    )
  })

  it('does not start a busy sequence without service context', async () => {
    const db = seqDb({
      getLatestMessage: vi.fn().mockResolvedValue(busyMessage(NOW - 30 * 60 * 1000)),
      listRecentMessages: vi.fn().mockResolvedValue([]),
    })
    const out = await scheduleSmartSequences(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(0)
    expect(db.insertFollowUp).not.toHaveBeenCalled()
  })

  it('does not start a sequence for an outbound greeting (no details sent)', async () => {
    const db = seqDb({
      getLatestMessage: vi.fn().mockResolvedValue(detailsMessage(NOW - 5 * 60 * 1000)),
    })
    vi.mocked(db.getLatestMessage).mockResolvedValue({
      id: 'msg-out-2',
      sender_type: 'business',
      content_text: 'Salam! Kaise hain aap?',
      created_at: iso(NOW - 5 * 60 * 1000),
    })
    const out = await scheduleSmartSequences(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(0)
    expect(db.insertFollowUp).not.toHaveBeenCalled()
  })

  it('does not start a sequence for an ordinary inbound message', async () => {
    const db = seqDb({
      getLatestMessage: vi.fn().mockResolvedValue(busyMessage(NOW - 30 * 60 * 1000, 'hello, thanks')),
    })
    const out = await scheduleSmartSequences(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(0)
    expect(db.insertFollowUp).not.toHaveBeenCalled()
  })

  it('enforces one sequence per conversation per 7 days', async () => {
    const db = seqDb({
      getLatestMessage: vi.fn().mockResolvedValue(detailsMessage(NOW - 5 * 60 * 1000)),
      getLatestFollowUp: vi.fn().mockResolvedValue(
        followUp({ status: 'sent', sent_at: iso(NOW - 2 * 24 * 60 * 60 * 1000) }),
      ),
    })
    const out = await scheduleSmartSequences(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(0)
    expect(out.skippedReasons.reminded_recently).toBe(1)
  })

  it('schedules again when the last follow-up is older than 7 days', async () => {
    const db = seqDb({
      getLatestMessage: vi.fn().mockResolvedValue(detailsMessage(NOW - 5 * 60 * 1000)),
      getLatestFollowUp: vi.fn().mockResolvedValue(
        followUp({ status: 'sent', sent_at: iso(NOW - 8 * 24 * 60 * 60 * 1000) }),
      ),
    })
    const out = await scheduleSmartSequences(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(1)
  })

  it('skips a stale trigger (details sent 5h ago, step 1 long overdue)', async () => {
    const db = seqDb({
      getLatestMessage: vi.fn().mockResolvedValue(detailsMessage(NOW - 5 * 60 * 60 * 1000)),
    })
    const out = await scheduleSmartSequences(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(0)
    expect(out.skippedReasons.stale_trigger).toBe(1)
  })

  it('skips a blocked contact, an AI-off chat, an existing order, or a pending row', async () => {
    const cases: [Partial<FollowUpsDb>, string][] = [
      [{ getContact: vi.fn().mockResolvedValue({ is_blocked: true }) }, 'blocked'],
      [{ getAiConfig: vi.fn().mockResolvedValue({ is_active: false, auto_reply_enabled: true }) }, 'ai_off'],
      [{ hasOrderDeal: vi.fn().mockResolvedValue(true) }, 'has_order'],
      [{ hasPendingFollowUp: vi.fn().mockResolvedValue(true) }, 'already_pending'],
    ]
    for (const [over, reason] of cases) {
      const db = fakeDb({
        listRecentConversations: vi.fn().mockResolvedValue([conv()]),
        getLatestMessage: vi.fn().mockResolvedValue(detailsMessage(NOW - 5 * 60 * 1000)),
        ...over,
      })
      const out = await scheduleSmartSequences(db, FALLBACK_PRICES, NOW)
      expect(out.scheduled).toBe(0)
      expect(out.skippedReasons[reason as 'blocked']).toBe(1)
    }
  })
})

describe('processDueFollowUps — stop-on-reply and chaining', () => {
  const sender = vi.fn().mockResolvedValue({ whatsapp_message_id: 'wamid-1' })

  beforeEach(() => {
    sender.mockClear()
  })

  function seqDueDb(over: Partial<FollowUpsDb> = {}): FollowUpsDb {
    return fakeDb({
      listDueFollowUps: vi.fn().mockResolvedValue([
        followUp({
          kind: 'silent_after_details',
          step: 1,
          message_text: 'Sir, humne aapke saath TikTok 1000 Likes ki complete details share kar di hain.',
          created_at: iso(NOW - 2 * 60 * 60 * 1000),
        }),
      ]),
      getLatestInboundAt: vi.fn().mockResolvedValue(iso(NOW - 3 * 60 * 60 * 1000)),
      ...over,
    })
  }

  it('cancels the pending step when the customer replied after scheduling', async () => {
    const db = seqDueDb({
      // Reply arrived 1h ago — after the step was scheduled 2h ago.
      getLatestInboundAt: vi.fn().mockResolvedValue(iso(NOW - 60 * 60 * 1000)),
    })
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.sent).toBe(0)
    expect(out.skippedReasons.customer_replied).toBe(1)
    expect(sender).not.toHaveBeenCalled()
    expect(db.updateFollowUp).toHaveBeenCalledWith('fu-1', { status: 'cancelled' })
  })

  it('does not cancel when the last reply predates scheduling', async () => {
    const db = seqDueDb()
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.sent).toBe(1)
    expect(out.skippedReasons.customer_replied).toBeUndefined()
  })

  it('chains the next step after a sent sequence step (10 min later for silent step 1 -> 2)', async () => {
    const db = seqDueDb()
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.sent).toBe(1)
    expect(db.insertFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({
        conversation_id: 'conv-1',
        kind: 'silent_after_details',
        step: 2,
        scheduled_for: iso(NOW + 10 * 60 * 1000),
        message_text: expect.stringContaining('confirm karna tha'),
      }),
    )
  })

  it('chains step 3 forty minutes after a sent silent step 2 (fires 60 min from trigger)', async () => {
    const db = seqDueDb({
      listDueFollowUps: vi.fn().mockResolvedValue([
        followUp({
          kind: 'silent_after_details',
          step: 2,
          message_text: 'Sir, bas ye confirm karna tha.',
          created_at: iso(NOW - 2 * 60 * 60 * 1000),
        }),
      ]),
    })
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.sent).toBe(1)
    expect(db.insertFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({
        conversation_id: 'conv-1',
        kind: 'silent_after_details',
        step: 3,
        scheduled_for: iso(NOW + 40 * 60 * 1000),
        message_text: expect.stringContaining('Koi pressure nahi'),
      }),
    )
  })

  it('queues busy step 2 — it falls 30h after the promise, outside the 24h window', async () => {
    const db = seqDueDb({
      listDueFollowUps: vi.fn().mockResolvedValue([
        followUp({
          kind: 'busy_payment_pending',
          step: 2,
          message_text: 'Sir, bas halka sa reminder.',
          created_at: iso(NOW - 30 * 60 * 60 * 1000),
        }),
      ]),
      // Last inbound was the busy promise 30h ago — before scheduling,
      // so no stop-on-reply, but the 24h window has expired.
      getLatestInboundAt: vi.fn().mockResolvedValue(iso(NOW - 30 * 60 * 60 * 1000)),
    })
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.sent).toBe(0)
    expect(out.queued).toBe(1)
    expect(sender).not.toHaveBeenCalled()
    expect(db.insertFollowUp).not.toHaveBeenCalled()
    expect(db.updateFollowUp).toHaveBeenCalledWith('fu-1', { status: 'queued' })
  })

  it('does not chain after the last silent step', async () => {
    const db = seqDueDb({
      listDueFollowUps: vi.fn().mockResolvedValue([
        followUp({
          kind: 'silent_after_details',
          step: 3,
          message_text: 'Sir, order abhi bhi open hai.',
          created_at: iso(NOW - 2 * 60 * 60 * 1000),
        }),
      ]),
      getLatestInboundAt: vi.fn().mockResolvedValue(iso(NOW - 3 * 60 * 60 * 1000)),
    })
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.sent).toBe(1)
    expect(db.insertFollowUp).not.toHaveBeenCalled()
  })

  it('still skips a sequence row when an order was placed since scheduling', async () => {
    const db = seqDueDb({ hasOrderDeal: vi.fn().mockResolvedValue(true) })
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.sent).toBe(0)
    expect(out.skippedReasons.has_order).toBe(1)
    expect(sender).not.toHaveBeenCalled()
  })

  it('does not chain a one-shot price-question row', async () => {
    const db = fakeDb({
      listDueFollowUps: vi.fn().mockResolvedValue([followUp()]),
      getLatestInboundAt: vi.fn().mockResolvedValue(iso(NOW - 60 * 60 * 1000)),
    })
    const out = await processDueFollowUps(db, sender, NOW)
    expect(out.sent).toBe(1)
    expect(db.insertFollowUp).not.toHaveBeenCalled()
  })
})

describe('runFollowUps — sequence precedence', () => {
  it('reports sequencesScheduled and does not double-schedule the legacy reminder', async () => {
    let pending = false
    const db = fakeDb({
      listRecentConversations: vi.fn().mockResolvedValue([conv()]),
      getLatestMessage: vi.fn().mockResolvedValue({
        id: 'msg-out-1',
        sender_type: 'business',
        content_text: 'TikTok 1000 Likes — Rs 150. Order karne ke liye reply karein!',
        created_at: iso(NOW - 5 * 60 * 1000),
      }),
      getLatestCustomerMessage: vi.fn().mockResolvedValue(priceMessage(NOW - 60 * 60 * 1000)),
      hasPendingFollowUp: vi.fn(async () => pending),
      insertFollowUp: vi.fn(async () => {
        pending = true
        return { id: 'fu-new' }
      }),
      listDueFollowUps: vi.fn().mockResolvedValue([]),
    })
    const out = await runFollowUps(db, FALLBACK_PRICES, vi.fn(), NOW)
    expect(out.scheduled).toBe(1)
    expect(out.sequencesScheduled).toBe(1)
    expect(db.insertFollowUp).toHaveBeenCalledTimes(1)
    expect(db.insertFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'silent_after_details' }),
    )
  })
})

describe('mapWithConcurrency', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  it('returns results in input order even when later items finish first', async () => {
    const out = await mapWithConcurrency([3, 1, 2], 2, async (n) => {
      await sleep((4 - n) * 10)
      return n * 10
    })
    expect(out).toEqual([30, 10, 20])
  })

  it('never exceeds the limit in flight', async () => {
    let inFlight = 0
    let max = 0
    await mapWithConcurrency(
      Array.from({ length: 10 }, (_, i) => i),
      3,
      async () => {
        inFlight += 1
        max = Math.max(max, inFlight)
        await sleep(20)
        inFlight -= 1
      },
    )
    expect(max).toBeLessThanOrEqual(3)
    expect(max).toBeGreaterThan(1)
  })

  it('runs everything when the limit exceeds the item count', async () => {
    expect(await mapWithConcurrency([1, 2], 10, async (n) => n + 1)).toEqual([2, 3])
  })

  it('returns [] for no items without calling fn', async () => {
    const fn = vi.fn()
    expect(await mapWithConcurrency([], 4, fn)).toEqual([])
    expect(fn).not.toHaveBeenCalled()
  })

  it('propagates a worker failure', async () => {
    await expect(
      mapWithConcurrency([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error('boom')
        return n
      }),
    ).rejects.toThrow('boom')
  })
})

describe('hasOrder', () => {
  it('checks deals and orders together and returns true when either exists', async () => {
    const db = fakeDb({ hasOrderDeal: vi.fn().mockResolvedValue(true) })
    expect(await hasOrder(db, 'acct-1', 'contact-1', 'conv-1')).toBe(true)
    expect(db.hasOrderDeal).toHaveBeenCalled()
    // Both queries run (one round trip, not two serial ones).
    expect(db.hasActiveOrder).toHaveBeenCalled()
  })

  it('returns false when neither check finds an order', async () => {
    expect(await hasOrder(fakeDb(), 'acct-1', 'contact-1', 'conv-1')).toBe(false)
  })
})

describe('bounded concurrency — 30s cron budget regression', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  /**
   * Fake DB where every call awaits `delayMs` and tracks in-flight
   * calls — a stand-in for the ~100-250ms PostgREST round trips
   * the live tick pays. Serial code pays the delay once per call
   * per item; concurrent code pays it once per wave.
   */
  function delayedDb(
    over: Partial<FollowUpsDb>,
    delayMs: number,
    tracker: { inFlight: number; max: number },
  ): FollowUpsDb {
    const db = fakeDb(over)
    for (const key of Object.keys(db) as (keyof FollowUpsDb)[]) {
      const orig = db[key] as (...args: unknown[]) => Promise<unknown>
      const wrapped = async (...args: unknown[]) => {
        tracker.inFlight += 1
        tracker.max = Math.max(tracker.max, tracker.inFlight)
        try {
          await sleep(delayMs)
          return await orig(...args)
        } finally {
          tracker.inFlight -= 1
        }
      }
      ;(db as unknown as Record<string, unknown>)[key] = wrapped
    }
    return db
  }

  it('schedules 12 price-question conversations concurrently, not serially', async () => {
    const tracker = { inFlight: 0, max: 0 }
    const convs = Array.from({ length: 12 }, (_, i) =>
      conv({ id: `conv-${i}`, contact_id: `contact-${i}` }),
    )
    const db = delayedDb(
      {
        listRecentConversations: vi.fn().mockResolvedValue(convs),
        getLatestCustomerMessage: vi.fn().mockResolvedValue(priceMessage(NOW - 60 * 60 * 1000)),
      },
      40,
      tracker,
    )
    const started = Date.now()
    const out = await scheduleNewFollowUps(db, FALLBACK_PRICES, NOW)
    const elapsed = Date.now() - started
    expect(out.scheduled).toBe(12)
    expect(out.skipped).toBe(0)
    // Serial would be 12 conversations x ~5 sequential 40ms steps
    // = ~2400ms; concurrent (limit 8) is ~2 waves x ~160ms.
    expect(elapsed).toBeLessThan(1200)
    // Proof the work actually overlapped instead of running one by one.
    expect(tracker.max).toBeGreaterThanOrEqual(4)
  })

  it('processes due rows concurrently with the same counts as serial', async () => {
    const tracker = { inFlight: 0, max: 0 }
    const rows = Array.from({ length: 6 }, (_, i) =>
      followUp({ id: `fu-${i + 1}`, conversation_id: `conv-${i + 1}`, contact_id: `contact-${i + 1}` }),
    )
    const db = delayedDb(
      {
        listDueFollowUps: vi.fn().mockResolvedValue(rows),
        getLatestInboundAt: vi.fn().mockResolvedValue(iso(NOW - 60 * 60 * 1000)),
      },
      40,
      tracker,
    )
    const sender = vi.fn().mockImplementation(async () => {
      await sleep(40)
      return { whatsapp_message_id: 'wamid-1' }
    })
    const started = Date.now()
    const out = await processDueFollowUps(db, sender, NOW)
    const elapsed = Date.now() - started
    expect(out.sent).toBe(6)
    expect(out.queued).toBe(0)
    expect(out.skipped).toBe(0)
    expect(sender).toHaveBeenCalledTimes(6)
    // Serial would be 6 rows x ~5 sequential 40ms steps = ~1200ms.
    expect(elapsed).toBeLessThan(800)
    expect(tracker.max).toBeGreaterThanOrEqual(3)
  })

  it('keeps mixed outcomes identical under concurrency', async () => {
    const tracker = { inFlight: 0, max: 0 }
    const convs = [
      conv({ id: 'conv-ok', contact_id: 'contact-ok' }),
      conv({ id: 'conv-blocked', contact_id: 'contact-blocked' }),
      conv({ id: 'conv-old', contact_id: 'contact-old' }),
    ]
    const db = delayedDb(
      {
        listRecentConversations: vi.fn().mockResolvedValue(convs),
        getLatestCustomerMessage: vi.fn(async (conversationId: string) => {
          if (conversationId === 'conv-old') {
            return { id: 'msg-old', content_text: 'hello, thanks', created_at: iso(NOW - 60 * 60 * 1000) }
          }
          return priceMessage(NOW - 60 * 60 * 1000)
        }),
        getContact: vi.fn(async (contactId: string) => ({
          is_blocked: contactId === 'contact-blocked',
        })),
      },
      10,
      tracker,
    )
    const out = await scheduleNewFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.scheduled).toBe(1)
    expect(out.skipped).toBe(2)
    expect(out.skippedReasons.blocked).toBe(1)
    expect(out.skippedReasons.not_price_question).toBe(1)
  })
})
