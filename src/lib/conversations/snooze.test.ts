import { describe, it, expect } from 'vitest'
import {
  computeSnoozeUntil,
  describeSnoozeUntil,
  isDue,
  isSnoozed,
} from './snooze'

describe('computeSnoozeUntil', () => {
  it('1h is exactly one hour from now', () => {
    const now = new Date('2026-12-08T10:00:00Z')
    expect(computeSnoozeUntil('1h', now)).toBe('2026-12-08T11:00:00.000Z')
  })

  it('3h is exactly three hours from now', () => {
    const now = new Date('2026-12-08T10:00:00Z')
    expect(computeSnoozeUntil('3h', now)).toBe('2026-12-08T13:00:00.000Z')
  })

  it('tomorrow is next-day 09:00 PKT (04:00 UTC) from a midday time', () => {
    // 2026-12-08 15:00 PKT = 10:00 UTC
    const now = new Date('2026-12-08T10:00:00Z')
    expect(computeSnoozeUntil('tomorrow', now)).toBe('2026-12-09T04:00:00.000Z')
  })

  it('tomorrow boundary: 23:30 PKT still lands on the next day 09:00 PKT', () => {
    // 2026-12-08 23:30 PKT = 18:30 UTC
    const now = new Date('2026-12-08T18:30:00Z')
    expect(computeSnoozeUntil('tomorrow', now)).toBe('2026-12-09T04:00:00.000Z')
  })

  it('tomorrow boundary: 08:00 PKT lands on the next day 09:00 PKT (+25h)', () => {
    // 2026-12-08 08:00 PKT = 03:00 UTC — tomorrow 09:00 is 25h away
    const now = new Date('2026-12-08T03:00:00Z')
    expect(computeSnoozeUntil('tomorrow', now)).toBe('2026-12-09T04:00:00.000Z')
  })

  it('tomorrow boundary: 31 Dec 23:30 PKT rolls over to 1 Jan 09:00 PKT', () => {
    // 2026-12-31 23:30 PKT = 18:30 UTC
    const now = new Date('2026-12-31T18:30:00Z')
    expect(computeSnoozeUntil('tomorrow', now)).toBe('2027-01-01T04:00:00.000Z')
  })

  it('tomorrow boundary: 31 Jan 23:30 PKT rolls over to 1 Feb 09:00 PKT', () => {
    // 2027-01-31 23:30 PKT = 18:30 UTC
    const now = new Date('2027-01-31T18:30:00Z')
    expect(computeSnoozeUntil('tomorrow', now)).toBe('2027-02-01T04:00:00.000Z')
  })
})

describe('isSnoozed', () => {
  const now = Date.parse('2026-12-08T10:00:00Z')

  it('true for a future deadline', () => {
    expect(isSnoozed('2026-12-08T11:00:00.000Z', now)).toBe(true)
  })

  it('false for a past deadline', () => {
    expect(isSnoozed('2026-12-08T09:00:00.000Z', now)).toBe(false)
  })

  it('false exactly at the deadline', () => {
    expect(isSnoozed('2026-12-08T10:00:00.000Z', now)).toBe(false)
  })

  it('false for null / undefined / invalid', () => {
    expect(isSnoozed(null, now)).toBe(false)
    expect(isSnoozed(undefined, now)).toBe(false)
    expect(isSnoozed('not-a-date', now)).toBe(false)
    expect(isSnoozed('', now)).toBe(false)
  })
})

describe('isDue', () => {
  const now = Date.parse('2026-12-08T10:00:00Z')

  it('true for a past deadline', () => {
    expect(isDue('2026-12-08T09:00:00.000Z', now)).toBe(true)
  })

  it('true exactly at the deadline', () => {
    expect(isDue('2026-12-08T10:00:00.000Z', now)).toBe(true)
  })

  it('false for a future deadline', () => {
    expect(isDue('2026-12-08T11:00:00.000Z', now)).toBe(false)
  })

  it('false for null / undefined / invalid', () => {
    expect(isDue(null, now)).toBe(false)
    expect(isDue(undefined, now)).toBe(false)
    expect(isDue('not-a-date', now)).toBe(false)
  })
})

describe('describeSnoozeUntil', () => {
  it('today bucket with Karachi time', () => {
    // now 2026-12-08 15:00 PKT; until 2026-12-08 18:00 PKT = 13:00 UTC
    const desc = describeSnoozeUntil(
      '2026-12-08T13:00:00.000Z',
      new Date('2026-12-08T10:00:00Z'),
    )
    expect(desc).toEqual({ day: 'today', time: '18:00', date: '8 Dec' })
  })

  it('tomorrow bucket for next-day 09:00 PKT', () => {
    const desc = describeSnoozeUntil(
      '2026-12-09T04:00:00.000Z',
      new Date('2026-12-08T10:00:00Z'),
    )
    expect(desc).toEqual({ day: 'tomorrow', time: '09:00', date: '9 Dec' })
  })

  it('other bucket for a deadline two days out', () => {
    const desc = describeSnoozeUntil(
      '2026-12-10T04:00:00.000Z',
      new Date('2026-12-08T10:00:00Z'),
    )
    expect(desc).toEqual({ day: 'other', time: '09:00', date: '10 Dec' })
  })

  it('null for an invalid timestamp', () => {
    expect(describeSnoozeUntil('not-a-date')).toBeNull()
  })
})
