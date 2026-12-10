import { describe, it, expect } from 'vitest'
import {
  buildReminderText,
  checkEligibility,
  isOrderStageName,
  isActiveOrderStatus,
  isRemindedRecently,
  isWithinWindow,
  scheduledFor,
  CUSTOMER_SERVICE_WINDOW_MS,
  REMINDER_COOLDOWN_MS,
  type EligibilityInput,
} from './eligibility'

const NOW = Date.parse('2026-12-08T14:00:00Z')

const eligible: EligibilityInput = {
  isBlocked: false,
  aiOn: true,
  hasOrder: false,
  alreadyPending: false,
  remindedRecently: false,
  isPriceQuestion: true,
}

describe('isWithinWindow', () => {
  it('is open 23h after the last inbound', () => {
    expect(isWithinWindow(new Date(NOW - 23 * 60 * 60 * 1000), NOW)).toBe(true)
  })
  it('is closed exactly 24h after the last inbound', () => {
    expect(isWithinWindow(new Date(NOW - CUSTOMER_SERVICE_WINDOW_MS), NOW)).toBe(false)
  })
  it('is closed with no inbound at all', () => {
    expect(isWithinWindow(null, NOW)).toBe(false)
  })
})

describe('isRemindedRecently', () => {
  it('is true 6 days after the last reminder', () => {
    expect(isRemindedRecently(new Date(NOW - 6 * 24 * 60 * 60 * 1000), NOW)).toBe(true)
  })
  it('is false exactly 7 days after the last reminder', () => {
    expect(isRemindedRecently(new Date(NOW - REMINDER_COOLDOWN_MS), NOW)).toBe(false)
  })
  it('is false when never reminded', () => {
    expect(isRemindedRecently(null, NOW)).toBe(false)
  })
})

describe('scheduledFor', () => {
  it('schedules 24h after the customer message', () => {
    const at = new Date('2026-12-07T14:00:00Z')
    expect(scheduledFor(at).toISOString()).toBe('2026-12-08T14:00:00.000Z')
  })
})

describe('isOrderStageName', () => {
  it.each(['Order Placed', 'Payment Done', 'Completed', 'Won', 'order placed', '  WON  '])(
    'treats %s as an order stage',
    (name) => expect(isOrderStageName(name)).toBe(true),
  )
  it.each(['New Lead', 'Qualified', 'Proposal Sent', 'Negotiation', '', null, undefined])(
    'does not treat %s as an order stage',
    (name) => expect(isOrderStageName(name)).toBe(false),
  )
})

describe('isActiveOrderStatus', () => {
  it.each(['order_placed', 'payment_done', 'delivered'])(
    'treats %s as an active order',
    (s) => expect(isActiveOrderStatus(s)).toBe(true),
  )
  it.each(['cancelled', '', null, undefined])(
    'does not treat %s as an active order',
    (s) => expect(isActiveOrderStatus(s)).toBe(false),
  )
})

describe('checkEligibility', () => {
  it('passes a clean conversation', () => {
    expect(checkEligibility(eligible)).toBeNull()
  })
  it.each([
    ['blocked', { ...eligible, isBlocked: true }],
    ['ai_off', { ...eligible, aiOn: false }],
    ['has_order', { ...eligible, hasOrder: true }],
    ['already_pending', { ...eligible, alreadyPending: true }],
    ['reminded_recently', { ...eligible, remindedRecently: true }],
    ['not_price_question', { ...eligible, isPriceQuestion: false }],
  ] as const)('returns %s', (reason, input) => {
    expect(checkEligibility(input)).toBe(reason)
  })
})

describe('buildReminderText', () => {
  it('names the service the customer asked about', () => {
    expect(buildReminderText('TikTok 1000 Likes')).toBe(
      "Hi! You asked about the price of TikTok 1000 Likes yesterday — still interested? Reply here and we'll get your order started.",
    )
  })
  it('never quotes a price (service name digits aside)', () => {
    expect(buildReminderText('TikTok 1000 Likes')).not.toMatch(/Rs\s*\d/)
    expect(buildReminderText('TikTok 1000 Likes')).not.toContain('150')
  })
  it('falls back to a generic service reference', () => {
    expect(buildReminderText(null)).toContain('one of our services')
  })
  it('never re-asks what the customer wants — with a service or without', () => {
    // MEMORY GUARD (2026-12-10): the legacy reminder references what
    // the customer already asked about; it must never ask "kya
    // chahiye" / "what do you want" for it again.
    const genericReAsk =
      /(aapko|apko)\s+kya\s+chahiye|kya\s+chahiye\s+aapko|kis\s+service\s+(ki\s+)?(zaroorat|chahiye)|konsi\s+service\s+chahiye|what\s+do\s+you\s+(want|need)|what\s+would\s+you\s+like/i
    expect(buildReminderText('TikTok 1000 Likes')).not.toMatch(genericReAsk)
    expect(buildReminderText(null)).not.toMatch(genericReAsk)
  })
})
