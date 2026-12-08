import { describe, it, expect } from 'vitest'
import {
  buildReceiptText,
  isWithin24hWindow,
  RECEIPT_WINDOW_MS,
  type ReceiptOrder,
} from './receipts'

function makeOrder(overrides: Partial<ReceiptOrder> = {}): ReceiptOrder {
  return {
    id: 'abcdef12-3456-7890-abcd-ef1234567890',
    service_name: 'TikTok 1000 Likes',
    quantity: 2,
    total_rs: 300,
    discount_rs: 0,
    wallet_deducted_rs: 0,
    created_at: '2026-12-08T10:30:00.000Z',
    ...overrides,
  }
}

describe('buildReceiptText', () => {
  it('renders the receipt with the short order id, service and amount', () => {
    const text = buildReceiptText({ order: makeOrder(), contactName: 'Ali' })
    expect(text).toContain('🧾 Receipt — Order #abcdef12')
    expect(text).toContain('Service: TikTok 1000 Likes x2')
    expect(text).toContain('Amount paid: Rs 300')
    expect(text).toContain('Date: 8 Dec 2026')
  })

  it('subtracts discount and wallet credit from the amount paid', () => {
    const text = buildReceiptText({
      order: makeOrder({
        total_rs: 1000,
        discount_rs: 100,
        wallet_deducted_rs: 150,
      }),
    })
    // 1000 - 100 - 150 = 750.
    expect(text).toContain('Amount paid: Rs 750')
  })

  it('never shows a negative amount paid', () => {
    const text = buildReceiptText({
      order: makeOrder({
        total_rs: 100,
        discount_rs: 80,
        wallet_deducted_rs: 50,
      }),
    })
    expect(text).toContain('Amount paid: Rs 0')
  })

  it('shows quantity 1 without special-casing', () => {
    const text = buildReceiptText({ order: makeOrder({ quantity: 1 }) })
    expect(text).toContain('Service: TikTok 1000 Likes x1')
  })
})

describe('isWithin24hWindow', () => {
  const now = new Date('2026-12-08T12:00:00.000Z')

  it('is inside the window for a message minutes ago', () => {
    expect(isWithin24hWindow(new Date('2026-12-08T11:59:00.000Z'), now)).toBe(
      true
    )
  })

  it('is inside the window at just under 24 hours', () => {
    expect(
      isWithin24hWindow(new Date(now.getTime() - RECEIPT_WINDOW_MS + 1000), now)
    ).toBe(true)
  })

  it('is outside the window past 24 hours', () => {
    expect(
      isWithin24hWindow(new Date(now.getTime() - RECEIPT_WINDOW_MS - 1000), now)
    ).toBe(false)
  })

  it('is outside the window for a message days ago', () => {
    expect(isWithin24hWindow(new Date('2026-12-01T12:00:00.000Z'), now)).toBe(
      false
    )
  })

  it('tolerates a few seconds of clock skew into the future', () => {
    expect(isWithin24hWindow(new Date(now.getTime() + 30_000), now)).toBe(true)
  })
})
