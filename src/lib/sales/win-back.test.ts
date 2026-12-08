import { describe, it, expect } from 'vitest'
import {
  buildWinBackAudience,
  parseWinBackDays,
  type WinBackContactInput,
  type WinBackOrderInput,
} from './win-back'

const NOW = Date.parse('2026-12-08T14:00:00Z')
const DAY = 24 * 60 * 60 * 1000
const iso = (ms: number) => new Date(ms).toISOString()

function contact(over: Partial<WinBackContactInput> = {}): WinBackContactInput {
  return { id: 'c-1', name: 'Ayesha', phone: '+923001234567', is_blocked: false, ...over }
}

function order(over: Partial<WinBackOrderInput> = {}): WinBackOrderInput {
  return { contact_id: 'c-1', total_rs: 150, created_at: iso(NOW - 40 * DAY), ...over }
}

describe('parseWinBackDays', () => {
  it('accepts 30/60/90', () => {
    expect(parseWinBackDays('30')).toBe(30)
    expect(parseWinBackDays('60')).toBe(60)
    expect(parseWinBackDays('90')).toBe(90)
  })
  it('defaults to 30 for anything else', () => {
    expect(parseWinBackDays(null)).toBe(30)
    expect(parseWinBackDays('7')).toBe(30)
    expect(parseWinBackDays('abc')).toBe(30)
  })
})

describe('buildWinBackAudience', () => {
  it('includes a contact whose last inbound is older than days', () => {
    const rows = buildWinBackAudience({
      contacts: [contact()],
      lastInboundByContact: new Map([['c-1', iso(NOW - 40 * DAY)]]),
      ordersByContact: new Map(),
      days: 30,
      now: NOW,
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({
      contact_id: 'c-1',
      name: 'Ayesha',
      phone: '+923001234567',
      last_message_at: iso(NOW - 40 * DAY),
      total_orders: 0,
      total_spent_rs: 0,
    })
  })

  it('excludes a contact with a recent inbound message', () => {
    const rows = buildWinBackAudience({
      contacts: [contact()],
      lastInboundByContact: new Map([['c-1', iso(NOW - 10 * DAY)]]),
      ordersByContact: new Map(),
      days: 30,
      now: NOW,
    })
    expect(rows).toHaveLength(0)
  })

  it('includes a contact with orders but no inbound message', () => {
    const rows = buildWinBackAudience({
      contacts: [contact()],
      lastInboundByContact: new Map(),
      ordersByContact: new Map([['c-1', [order(), order({ total_rs: 500 })]]]),
      days: 30,
      now: NOW,
    })
    expect(rows).toHaveLength(1)
    expect(rows[0].last_message_at).toBeNull()
    expect(rows[0].total_orders).toBe(2)
    expect(rows[0].total_spent_rs).toBe(650)
  })

  it('excludes a contact with no messages and no orders', () => {
    const rows = buildWinBackAudience({
      contacts: [contact()],
      lastInboundByContact: new Map(),
      ordersByContact: new Map(),
      days: 30,
      now: NOW,
    })
    expect(rows).toHaveLength(0)
  })

  it('excludes blocked contacts', () => {
    const rows = buildWinBackAudience({
      contacts: [contact({ is_blocked: true })],
      lastInboundByContact: new Map([['c-1', iso(NOW - 40 * DAY)]]),
      ordersByContact: new Map(),
      days: 30,
      now: NOW,
    })
    expect(rows).toHaveLength(0)
  })

  it('treats a recent order as activity even when messages are old', () => {
    const rows = buildWinBackAudience({
      contacts: [contact()],
      lastInboundByContact: new Map([['c-1', iso(NOW - 40 * DAY)]]),
      ordersByContact: new Map([['c-1', [order({ created_at: iso(NOW - 5 * DAY) })]]]),
      days: 30,
      now: NOW,
    })
    expect(rows).toHaveLength(0)
  })

  it('orders by last activity desc and caps at the limit', () => {
    const contacts = [contact({ id: 'c-1' }), contact({ id: 'c-2' }), contact({ id: 'c-3' })]
    const rows = buildWinBackAudience({
      contacts,
      lastInboundByContact: new Map([
        ['c-1', iso(NOW - 90 * DAY)],
        ['c-2', iso(NOW - 40 * DAY)],
        ['c-3', iso(NOW - 60 * DAY)],
      ]),
      ordersByContact: new Map(),
      days: 30,
      now: NOW,
      limit: 2,
    })
    expect(rows.map((r) => r.contact_id)).toEqual(['c-2', 'c-3'])
  })
})
