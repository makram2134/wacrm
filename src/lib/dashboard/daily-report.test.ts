import { describe, expect, it, vi } from 'vitest'
import {
  countInWindow,
  countUnreplied,
  loadDailyReport,
  REPORT_TIME_ZONE,
  summarizeOrders,
  yesterdayWindow,
  type OrderRow,
  type UnrepliedRow,
} from './daily-report'

describe('yesterdayWindow', () => {
  it('uses the Asia/Karachi calendar day by default', () => {
    // 2026-12-08 01:00 PKT — yesterday in Karachi is 2026-12-07.
    const now = new Date('2026-12-07T20:00:00Z')
    const w = yesterdayWindow(now)
    expect(w).toEqual({
      start: '2026-12-06T19:00:00.000Z',
      end: '2026-12-07T19:00:00.000Z',
      year: 2026,
      month: 12,
      day: 7,
    })
  })

  it('steps back a calendar day, not 24 hours, near midnight', () => {
    // 23:30 PKT on Dec 7 — yesterday is Dec 6, even though Dec 7 00:00
    // PKT was only 23.5 hours ago.
    const w = yesterdayWindow(new Date('2026-12-07T18:30:00Z'))
    expect(w.start).toBe('2026-12-05T19:00:00.000Z')
    expect(w.end).toBe('2026-12-06T19:00:00.000Z')
    expect([w.year, w.month, w.day]).toEqual([2026, 12, 6])
  })

  it('at exactly midnight the new day has already started', () => {
    // 2026-12-08 00:00 PKT sharp — yesterday is Dec 7.
    const w = yesterdayWindow(new Date('2026-12-07T19:00:00Z'))
    expect(w.start).toBe('2026-12-06T19:00:00.000Z')
    expect(w.end).toBe('2026-12-07T19:00:00.000Z')
    expect([w.year, w.month, w.day]).toEqual([2026, 12, 7])
  })

  it('crosses month and year boundaries', () => {
    // 2027-01-01 10:00 PKT — yesterday is 2026-12-31.
    const w = yesterdayWindow(new Date('2027-01-01T05:00:00Z'))
    expect(w.start).toBe('2026-12-30T19:00:00.000Z')
    expect(w.end).toBe('2026-12-31T19:00:00.000Z')
    expect([w.year, w.month, w.day]).toEqual([2026, 12, 31])
  })

  it('handles a DST-shortened day as a 23-hour window', () => {
    // US spring forward: 2026-03-08 is 23 hours in America/New_York.
    // "Now" is 2026-03-09 12:00 EDT, so yesterday is Mar 8.
    const w = yesterdayWindow(new Date('2026-03-09T16:00:00Z'), 'America/New_York')
    expect(w.start).toBe('2026-03-08T05:00:00.000Z')
    expect(w.end).toBe('2026-03-09T04:00:00.000Z')
    expect([w.year, w.month, w.day]).toEqual([2026, 3, 8])
  })

  it('handles a DST-lengthened day as a 25-hour window', () => {
    // US fall back: 2026-11-01 is 25 hours in America/New_York.
    // "Now" is 2026-11-02 12:00 EST, so yesterday is Nov 1.
    const w = yesterdayWindow(new Date('2026-11-02T17:00:00Z'), 'America/New_York')
    expect(w.start).toBe('2026-11-01T04:00:00.000Z')
    expect(w.end).toBe('2026-11-02T05:00:00.000Z')
    expect([w.year, w.month, w.day]).toEqual([2026, 11, 1])
  })

  it('defaults to the Asia/Karachi zone', () => {
    expect(REPORT_TIME_ZONE).toBe('Asia/Karachi')
  })
})

describe('countInWindow', () => {
  const start = '2026-12-06T19:00:00.000Z'
  const end = '2026-12-07T19:00:00.000Z'
  const rows = [
    { created_at: '2026-12-06T18:59:59.999Z' }, // just before: out
    { created_at: '2026-12-06T19:00:00.000Z' }, // exactly at start: in
    { created_at: '2026-12-07T12:00:00.000Z' }, // inside: in
    { created_at: '2026-12-07T19:00:00.000Z' }, // exactly at end: out
    { created_at: '2026-12-07T19:00:00.001Z' }, // just after: out
    { created_at: 'not-a-date' }, // unparseable: ignored
  ]

  it('is inclusive at the start and exclusive at the end', () => {
    expect(countInWindow(rows, start, end)).toBe(2)
  })
})

describe('countUnreplied', () => {
  const row = (overrides: Partial<UnrepliedRow>): UnrepliedRow => ({
    status: 'open',
    last_inbound_at: '2026-12-07T10:00:00Z',
    last_reply_at: null,
    ...overrides,
  })

  it('counts a chat with inbound mail and no reply ever', () => {
    expect(countUnreplied([row({})])).toBe(1)
  })

  it('counts a chat whose latest inbound is newer than the last reply', () => {
    expect(
      countUnreplied([row({ last_reply_at: '2026-12-07T09:00:00Z' })]),
    ).toBe(1)
  })

  it('does not count a chat replied to after the latest inbound', () => {
    expect(
      countUnreplied([row({ last_reply_at: '2026-12-07T11:00:00Z' })]),
    ).toBe(0)
  })

  it('treats a reply at exactly the inbound instant as a reply', () => {
    expect(
      countUnreplied([row({ last_reply_at: '2026-12-07T10:00:00Z' })]),
    ).toBe(0)
  })

  it('skips closed chats and chats with no inbound mail', () => {
    expect(
      countUnreplied([
        row({ status: 'closed' }),
        row({ last_inbound_at: null }),
        row({ status: 'pending' }),
      ]),
    ).toBe(1)
  })

  it('counts each waiting chat once', () => {
    expect(countUnreplied([row({}), row({}), row({ last_reply_at: '2026-12-07T11:00:00Z' })])).toBe(2)
  })
})

describe('summarizeOrders', () => {
  const order = (overrides: Partial<OrderRow>): OrderRow => ({
    status: 'order_placed',
    total_rs: 150,
    ...overrides,
  })

  it('sums the stored total_rs of non-cancelled orders', () => {
    expect(
      summarizeOrders([
        order({ total_rs: 150 }),
        order({ status: 'payment_done', total_rs: 500 }),
        order({ status: 'delivered', total_rs: 1000 }),
      ]),
    ).toEqual({ count: 3, totalRs: 1650 })
  })

  it('excludes cancelled orders from both the count and the total', () => {
    expect(
      summarizeOrders([
        order({ total_rs: 150 }),
        order({ status: 'cancelled', total_rs: 9999 }),
      ]),
    ).toEqual({ count: 1, totalRs: 150 })
  })

  it('coerces string totals and ignores non-numeric ones', () => {
    expect(
      summarizeOrders([
        order({ total_rs: '250.50' }),
        order({ total_rs: null }),
      ]),
    ).toEqual({ count: 2, totalRs: 250.5 })
  })

  it('is empty for no orders', () => {
    expect(summarizeOrders([])).toEqual({ count: 0, totalRs: 0 })
  })
})

describe('loadDailyReport', () => {
  /** Minimal thenable stand-in for a Supabase query builder. */
  function makeQuery(result: { data: unknown; error: unknown; count?: number | null }) {
    const q: Record<string, unknown> = {}
    const chainable = () => q
    for (const method of ['select', 'gte', 'lt', 'neq', 'not', 'order', 'limit']) {
      q[method] = chainable
    }
    q.then = (resolve: (value: unknown) => void, reject?: (reason: unknown) => void) =>
      Promise.resolve(result).then(resolve, reject)
    return q
  }

  it('queries the Karachi yesterday window and aggregates the three stats', async () => {
    const now = new Date('2026-12-07T20:00:00Z') // 2026-12-08 01:00 PKT
    const queries: Record<string, unknown> = {
      conversations: makeQuery({
        data: null,
        error: null,
        count: 4,
      }),
      orders: makeQuery({
        data: [
          { id: 'o1', total_rs: 150, status: 'order_placed' },
          { id: 'o2', total_rs: 300, status: 'cancelled' },
        ],
        error: null,
      }),
    }
    // The second conversations call (unreplied scan) needs its own rows;
    // from() is called once per table here, so return the unreplied rows
    // on the second call for that table.
    const calls: string[] = []
    const db = {
      from: vi.fn((table: string) => {
        calls.push(table)
        if (table === 'conversations' && calls.filter((t) => t === 'conversations').length === 2) {
          return makeQuery({
            data: [
              { id: 'c1', status: 'open', last_inbound_at: '2026-12-07T10:00:00Z', last_reply_at: null },
              { id: 'c2', status: 'open', last_inbound_at: '2026-12-07T09:00:00Z', last_reply_at: '2026-12-07T09:30:00Z' },
            ],
            error: null,
          })
        }
        return queries[table]
      }),
    }

    const result = await loadDailyReport(db as never, now)
    expect(result).toEqual({
      windowStart: '2026-12-06T19:00:00.000Z',
      windowEnd: '2026-12-07T19:00:00.000Z',
      date: { year: 2026, month: 12, day: 7 },
      newLeads: 4,
      ordersPlaced: 1,
      ordersTotalRs: 150,
      unreplied: 1,
    })
    expect(db.from).toHaveBeenCalledWith('conversations')
    expect(db.from).toHaveBeenCalledWith('orders')
  })

  it('throws when any of the three queries fails', async () => {
    const failing = makeQuery({ data: null, error: { message: 'boom' } })
    const ok = makeQuery({ data: [], error: null, count: 0 })
    const db = { from: vi.fn((table: string) => (table === 'orders' ? failing : ok)) }
    await expect(loadDailyReport(db as never, new Date('2026-12-07T20:00:00Z'))).rejects.toEqual({
      message: 'boom',
    })
  })
})
