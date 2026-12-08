/**
 * Appointment booking (Phase 4, feature 13) — book a call /
 * appointment slot in-chat (date/time, purpose, contact), stored
 * in `appointments`, listed in-app with upcoming reminders.
 *
 * Pure validation + status transitions live here; the API routes
 * own the Supabase calls. Nothing here sends a reminder message
 * — the "upcoming reminders" surface is the upcoming list on the
 * Experience → Voice page (an appointment within the reminder
 * window shows as due). A future cron can use
 * `isAppointmentDueForReminder` to send a WhatsApp nudge.
 */

export type AppointmentStatus = 'booked' | 'completed' | 'cancelled'

export const APPOINTMENT_STATUSES: readonly AppointmentStatus[] = [
  'booked',
  'completed',
  'cancelled',
]

/** How far ahead an appointment counts as "due for a reminder". */
export const APPOINTMENT_REMINDER_LEAD_MINUTES = 60

export const APPOINTMENT_PURPOSE_MAX_CHARS = 500

export interface AppointmentRow {
  id: string
  account_id: string
  contact_id: string
  scheduled_at: string
  purpose: string | null
  status: AppointmentStatus
  created_at: string
}

export function isValidAppointmentStatus(
  value: unknown,
): value is AppointmentStatus {
  return (
    typeof value === 'string' &&
    (APPOINTMENT_STATUSES as readonly string[]).includes(value)
  )
}

export function validateAppointmentInput(
  input: {
    contact_id?: unknown
    scheduled_at?: unknown
    purpose?: unknown
  },
  nowMs: number = Date.now(),
): (
  | { ok: true; contactId: string; scheduledAt: Date; purpose: string | null }
  | { ok: false; error: string }
) {
  const contactId =
    typeof input.contact_id === 'string' ? input.contact_id.trim() : ''
  if (!contactId) {
    return { ok: false, error: 'contact_id is required' }
  }
  if (typeof input.scheduled_at !== 'string' || !input.scheduled_at.trim()) {
    return { ok: false, error: 'scheduled_at is required' }
  }
  const scheduledAt = new Date(input.scheduled_at)
  if (Number.isNaN(scheduledAt.getTime())) {
    return { ok: false, error: 'scheduled_at is not a valid date/time' }
  }
  if (scheduledAt.getTime() <= nowMs) {
    return { ok: false, error: 'scheduled_at must be in the future' }
  }
  let purpose: string | null = null
  if (input.purpose !== undefined && input.purpose !== null) {
    if (typeof input.purpose !== 'string') {
      return { ok: false, error: 'purpose must be text' }
    }
    purpose = input.purpose.trim() || null
    if (purpose && purpose.length > APPOINTMENT_PURPOSE_MAX_CHARS) {
      return {
        ok: false,
        error: `purpose is too long (max ${APPOINTMENT_PURPOSE_MAX_CHARS} characters)`,
      }
    }
  }
  return { ok: true, contactId, scheduledAt, purpose }
}

/** A booked appointment whose time has not passed yet. */
export function isUpcomingAppointment(
  row: Pick<AppointmentRow, 'status' | 'scheduled_at'>,
  nowMs: number = Date.now(),
): boolean {
  if (row.status !== 'booked') return false
  return new Date(row.scheduled_at).getTime() >= nowMs
}

/**
 * A booked appointment starting within the reminder window
 * (default: the next 60 minutes). Used by the upcoming list and
 * by any future reminder sender.
 */
export function isAppointmentDueForReminder(
  row: Pick<AppointmentRow, 'status' | 'scheduled_at'>,
  nowMs: number = Date.now(),
  leadMinutes: number = APPOINTMENT_REMINDER_LEAD_MINUTES,
): boolean {
  if (row.status !== 'booked') return false
  const at = new Date(row.scheduled_at).getTime()
  return at >= nowMs && at <= nowMs + leadMinutes * 60_000
}

/**
 * Status transitions. Booked is the only live state; completed
 * and cancelled are terminal — a finished appointment is never
 * re-booked, the agent books a new one instead.
 */
export function canTransitionAppointment(
  from: AppointmentStatus,
  to: AppointmentStatus,
): boolean {
  if (from === to) return false
  if (from !== 'booked') return false
  return to === 'completed' || to === 'cancelled'
}
