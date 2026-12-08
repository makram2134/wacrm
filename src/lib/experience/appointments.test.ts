import { describe, it, expect } from 'vitest'
import {
  canTransitionAppointment,
  isAppointmentDueForReminder,
  isUpcomingAppointment,
  validateAppointmentInput,
} from './appointments'

const NOW = new Date('2026-12-08T12:00:00Z').getTime()

describe('validateAppointmentInput', () => {
  it('accepts a future appointment with a purpose', () => {
    const result = validateAppointmentInput(
      {
        contact_id: 'contact-1',
        scheduled_at: '2026-12-09T10:00:00Z',
        purpose: 'Call about TikTok order',
      },
      NOW,
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.contactId).toBe('contact-1')
      expect(result.purpose).toBe('Call about TikTok order')
    }
  })

  it('accepts an appointment with no purpose', () => {
    const result = validateAppointmentInput(
      { contact_id: 'c1', scheduled_at: '2026-12-09T10:00:00Z' },
      NOW,
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.purpose).toBeNull()
  })

  it('rejects a missing contact', () => {
    const result = validateAppointmentInput(
      { scheduled_at: '2026-12-09T10:00:00Z' },
      NOW,
    )
    expect(result).toEqual({ ok: false, error: 'contact_id is required' })
  })

  it('rejects a past date', () => {
    const result = validateAppointmentInput(
      { contact_id: 'c1', scheduled_at: '2026-12-08T11:00:00Z' },
      NOW,
    )
    expect(result).toEqual({
      ok: false,
      error: 'scheduled_at must be in the future',
    })
  })

  it('rejects an unparseable date', () => {
    const result = validateAppointmentInput(
      { contact_id: 'c1', scheduled_at: 'tomorrow-ish' },
      NOW,
    )
    expect(result).toEqual({
      ok: false,
      error: 'scheduled_at is not a valid date/time',
    })
  })

  it('rejects an over-long purpose', () => {
    const result = validateAppointmentInput(
      {
        contact_id: 'c1',
        scheduled_at: '2026-12-09T10:00:00Z',
        purpose: 'x'.repeat(501),
      },
      NOW,
    )
    expect(result.ok).toBe(false)
  })
})

describe('isUpcomingAppointment / isAppointmentDueForReminder', () => {
  const bookedSoon = {
    status: 'booked' as const,
    scheduled_at: '2026-12-08T12:30:00Z',
  }
  const bookedLater = {
    status: 'booked' as const,
    scheduled_at: '2026-12-09T12:00:00Z',
  }
  const cancelled = {
    status: 'cancelled' as const,
    scheduled_at: '2026-12-08T12:30:00Z',
  }

  it('flags a future booked appointment as upcoming', () => {
    expect(isUpcomingAppointment(bookedSoon, NOW)).toBe(true)
    expect(isUpcomingAppointment(bookedLater, NOW)).toBe(true)
    expect(isUpcomingAppointment(cancelled, NOW)).toBe(false)
  })

  it('flags only the next-60-minutes window as due for a reminder', () => {
    expect(isAppointmentDueForReminder(bookedSoon, NOW)).toBe(true)
    expect(isAppointmentDueForReminder(bookedLater, NOW)).toBe(false)
    expect(isAppointmentDueForReminder(cancelled, NOW)).toBe(false)
  })
})

describe('canTransitionAppointment', () => {
  it('allows booked → completed and booked → cancelled only', () => {
    expect(canTransitionAppointment('booked', 'completed')).toBe(true)
    expect(canTransitionAppointment('booked', 'cancelled')).toBe(true)
    expect(canTransitionAppointment('completed', 'booked')).toBe(false)
    expect(canTransitionAppointment('cancelled', 'booked')).toBe(false)
    expect(canTransitionAppointment('booked', 'booked')).toBe(false)
  })
})
