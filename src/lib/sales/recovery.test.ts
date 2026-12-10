import { describe, it, expect, vi } from 'vitest'
import {
  ABANDONED_REMIND_AFTER_MS,
  UPSELL_LOOKBACK_MS,
  buildAbandonedText,
  buildUpsellText,
  pickUpsellSuggestion,
  scheduleSalesFollowUps,
  shouldQueueUpsell,
  shouldRemindAbandoned,
} from './recovery'
import type { FollowUpsDb, SalesOrderRow } from '@/lib/follow-ups/runner'
import { FALLBACK_PRICES } from '@/lib/store-prices'

const NOW = Date.parse('2026-12-08T14:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()

function order(over: Partial<SalesOrderRow> = {}): SalesOrderRow {
  return {
    id: 'ord-1',
    account_id: 'acct-1',
    contact_id: 'contact-1',
    conversation_id: 'conv-1',
    service_name: 'TikTok 1000 Likes',
    status: 'order_placed',
    payment_proof_message_id: null,
    total_rs: 150,
    created_at: iso(NOW - 7 * 60 * 60 * 1000),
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

describe('shouldRemindAbandoned', () => {
  const base = { status: 'order_placed', payment_proof_message_id: null, created_at: iso(NOW - 7 * 60 * 60 * 1000) }
  it('reminds an unpaid order placed > 6h ago', () => {
    expect(shouldRemindAbandoned(base, NOW)).toBe(true)
  })
  it('does not remind a fresh order (< 6h)', () => {
    expect(
      shouldRemindAbandoned({ ...base, created_at: iso(NOW - ABANDONED_REMIND_AFTER_MS + 60_000) }, NOW),
    ).toBe(false)
  })
  it('does not remind once payment proof arrived', () => {
    expect(shouldRemindAbandoned({ ...base, payment_proof_message_id: 'msg-9' }, NOW)).toBe(false)
  })
  it('does not remind paid / delivered / cancelled orders', () => {
    for (const status of ['payment_done', 'delivered', 'cancelled']) {
      expect(shouldRemindAbandoned({ ...base, status }, NOW)).toBe(false)
    }
  })
})

describe('shouldQueueUpsell', () => {
  it('queues a delivered order', () => {
    expect(shouldQueueUpsell({ status: 'delivered', payment_proof_message_id: null, created_at: iso(NOW) }, NOW)).toBe(true)
  })
  it('does not queue an undelivered order', () => {
    expect(shouldQueueUpsell({ status: 'payment_done', payment_proof_message_id: null, created_at: iso(NOW) }, NOW)).toBe(false)
  })
  it('does not queue a delivery older than 48h', () => {
    expect(
      shouldQueueUpsell(
        { status: 'delivered', payment_proof_message_id: null, created_at: iso(NOW), updated_at: iso(NOW - UPSELL_LOOKBACK_MS - 60_000) },
        NOW,
      ),
    ).toBe(false)
  })
})

describe('message builders', () => {
  it('abandoned text names the service and its real total', () => {
    const text = buildAbandonedText('TikTok 1000 Likes', 150)
    expect(text).toContain('TikTok 1000 Likes')
    expect(text).toContain('Rs 150')
    expect(text).toContain('payment')
  })
  it('upsell text names the delivered service and the related service + price', () => {
    const text = buildUpsellText('TikTok 1000 Likes', 'TikTok 1000 Views', 50)
    expect(text).toContain('TikTok 1000 Likes')
    expect(text).toContain('TikTok 1000 Views')
    expect(text).toContain('Rs 50')
    expect(text).not.toContain('You asked about the price')
  })
  it('neither sales text ever re-asks what the customer wants', () => {
    // MEMORY GUARD (2026-12-10): both sales texts name the order /
    // delivered service the customer already has; neither may ask
    // "kya chahiye" / "what do you want" for it again.
    const genericReAsk =
      /(aapko|apko)\s+kya\s+chahiye|kya\s+chahiye\s+aapko|kis\s+service\s+(ki\s+)?(zaroorat|chahiye)|konsi\s+service\s+chahiye|what\s+do\s+you\s+(want|need)|what\s+would\s+you\s+like/i
    expect(buildAbandonedText('TikTok 1000 Likes', 150)).not.toMatch(
      genericReAsk,
    )
    expect(
      buildUpsellText('TikTok 1000 Likes', 'TikTok 1000 Views', 50),
    ).not.toMatch(genericReAsk)
  })
})

describe('pickUpsellSuggestion', () => {
  it('prefers another service from the same category', () => {
    const pick = pickUpsellSuggestion('TikTok 1000 Likes', FALLBACK_PRICES)
    expect(pick).not.toBeNull()
    expect(pick?.name).toContain('TikTok')
    expect(pick?.name).not.toBe('TikTok 1000 Likes')
    expect(pick?.priceRs).toBeGreaterThan(0)
  })
  it('falls back to any other service when the category has one entry', () => {
    const pick = pickUpsellSuggestion('Facebook 1000 Followers Page', FALLBACK_PRICES)
    expect(pick).not.toBeNull()
    expect(pick?.name).not.toBe('Facebook 1000 Followers Page')
  })
  it('returns null when there is nothing else to suggest', () => {
    expect(
      pickUpsellSuggestion('TikTok 1000 Likes', [
        { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [150] },
      ]),
    ).toBeNull()
  })
})

describe('scheduleSalesFollowUps', () => {
  it('schedules an abandoned-order follow-up with kind + prepared text', async () => {
    const db = fakeDb({ listAbandonedOrders: vi.fn().mockResolvedValue([order()]) })
    const out = await scheduleSalesFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.abandonedScheduled).toBe(1)
    expect(out.upsellScheduled).toBe(0)
    expect(db.insertFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({
        conversation_id: 'conv-1',
        service_name: 'TikTok 1000 Likes',
        kind: 'abandoned_order',
        message_text: expect.stringContaining('Rs 150'),
        scheduled_for: iso(NOW),
      }),
    )
    // The abandoned cutoff is now - 6h.
    expect(db.listAbandonedOrders).toHaveBeenCalledWith(iso(NOW - ABANDONED_REMIND_AFTER_MS), 50)
  })

  it('schedules an upsell follow-up for a delivered order', async () => {
    const delivered = order({
      id: 'ord-2',
      status: 'delivered',
      service_name: 'TikTok 1000 Likes',
      created_at: iso(NOW - 24 * 60 * 60 * 1000),
    })
    const db = fakeDb({ listRecentlyDelivered: vi.fn().mockResolvedValue([delivered]) })
    const out = await scheduleSalesFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.upsellScheduled).toBe(1)
    expect(db.insertFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'upsell_after_delivery',
        message_text: expect.stringContaining('TikTok 1000 Likes'),
      }),
    )
  })

  it('skips a blocked contact', async () => {
    const db = fakeDb({
      listAbandonedOrders: vi.fn().mockResolvedValue([order()]),
      getContact: vi.fn().mockResolvedValue({ is_blocked: true }),
    })
    const out = await scheduleSalesFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.abandonedScheduled).toBe(0)
    expect(out.skippedReasons.blocked).toBe(1)
    expect(db.insertFollowUp).not.toHaveBeenCalled()
  })

  it('skips an AI-off chat', async () => {
    const db = fakeDb({
      listAbandonedOrders: vi.fn().mockResolvedValue([order()]),
      getConversationFlags: vi.fn().mockResolvedValue({
        ai_autoreply_disabled: true,
        ai_autoreply_override: false,
        assigned_agent_id: null,
      }),
    })
    const out = await scheduleSalesFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.abandonedScheduled).toBe(0)
    expect(out.skippedReasons.ai_off).toBe(1)
  })

  it('skips when a pending follow-up already exists', async () => {
    const db = fakeDb({
      listAbandonedOrders: vi.fn().mockResolvedValue([order()]),
      hasPendingFollowUp: vi.fn().mockResolvedValue(true),
    })
    const out = await scheduleSalesFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.abandonedScheduled).toBe(0)
    expect(out.skippedReasons.already_pending).toBe(1)
  })

  it('skips when a follow-up was sent inside 7 days', async () => {
    const db = fakeDb({
      listAbandonedOrders: vi.fn().mockResolvedValue([order()]),
      getLatestFollowUp: vi.fn().mockResolvedValue({
        id: 'fu-1',
        account_id: 'acct-1',
        conversation_id: 'conv-1',
        contact_id: 'contact-1',
        service_name: 'TikTok 1000 Likes',
        scheduled_for: iso(NOW - 2 * 24 * 60 * 60 * 1000),
        status: 'sent',
        sent_at: iso(NOW - 2 * 24 * 60 * 60 * 1000),
        created_at: iso(NOW - 3 * 24 * 60 * 60 * 1000),
      }),
    })
    const out = await scheduleSalesFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.abandonedScheduled).toBe(0)
    expect(out.skippedReasons.reminded_recently).toBe(1)
  })

  it('skips the upsell when there is nothing to suggest', async () => {
    const delivered = order({ id: 'ord-2', status: 'delivered' })
    const db = fakeDb({ listRecentlyDelivered: vi.fn().mockResolvedValue([delivered]) })
    const out = await scheduleSalesFollowUps(
      db,
      [{ category: 'TikTok', name: 'TikTok 1000 Likes', prices: [150] }],
      NOW,
    )
    expect(out.upsellScheduled).toBe(0)
    expect(out.skippedReasons.no_upsell_suggestion).toBe(1)
  })

  it('treats a lost insert race as already-pending, not a crash', async () => {
    const db = fakeDb({
      listAbandonedOrders: vi.fn().mockResolvedValue([order()]),
      insertFollowUp: vi.fn().mockResolvedValue(null),
    })
    const out = await scheduleSalesFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out.abandonedScheduled).toBe(0)
    expect(out.skippedReasons.already_pending).toBe(1)
  })

  it('schedules nothing when both lists are empty', async () => {
    const db = fakeDb()
    const out = await scheduleSalesFollowUps(db, FALLBACK_PRICES, NOW)
    expect(out).toEqual({ abandonedScheduled: 0, upsellScheduled: 0, skipped: 0, skippedReasons: {} })
    expect(db.insertFollowUp).not.toHaveBeenCalled()
  })
})

describe('scheduleSalesFollowUps — bounded concurrency', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  /**
   * Fake DB where every call awaits `delayMs` and tracks in-flight
   * calls — a stand-in for the PostgREST round trips the live tick
   * pays per order. Serial code pays the delay once per call per
   * order; concurrent code pays it once per wave.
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

  it('schedules many abandoned orders concurrently with the same counts', async () => {
    const tracker = { inFlight: 0, max: 0 }
    const orders = Array.from({ length: 10 }, (_, i) =>
      order({ id: `ord-${i}`, conversation_id: `conv-${i}`, contact_id: `contact-${i}` }),
    )
    const db = delayedDb(
      { listAbandonedOrders: vi.fn().mockResolvedValue(orders) },
      40,
      tracker,
    )
    const started = Date.now()
    const out = await scheduleSalesFollowUps(db, FALLBACK_PRICES, NOW)
    const elapsed = Date.now() - started
    expect(out.abandonedScheduled).toBe(10)
    expect(out.upsellScheduled).toBe(0)
    expect(out.skipped).toBe(0)
    // Serial would be 10 orders x ~3 sequential 40ms steps = ~1200ms.
    expect(elapsed).toBeLessThan(800)
    // Proof the work actually overlapped instead of running one by one.
    expect(tracker.max).toBeGreaterThanOrEqual(3)
  })
})
