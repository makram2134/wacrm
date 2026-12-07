/**
 * Shared AI auto-reply state transitions.
 *
 * The single-chat endpoint POST /api/ai/autoreply/[conversationId] is
 * the canonical control for the per-chat AI toggle — the inbox header
 * switch, the Take over / Resume AI banner, the AI Chats manager page
 * and the bulk route below must all write exactly the same fields.
 * These builders are that single source of truth: the endpoint and the
 * bulk route both call them, so a bulk "Turn ON" can never drift from
 * flipping the switch ON by hand.
 *
 *   ON  (paused: false) → clear the pause, pin AI on for this chat
 *         (`ai_autoreply_override`), release any human assignment, and
 *         reset the reply counter / handoff note so the bot gets a
 *         fresh start.
 *   OFF (paused: true)  → pause the bot and clear the pin. Assignment
 *         only changes when the caller explicitly asks for it
 *         (`assign_to_me`, the "Take over" flow); the bulk actions pass
 *         no assignee, so they never reassign a thread.
 */

/** Account operating timezone — "today" is a calendar day in PKT. */
export const ACCOUNT_TIMEZONE = 'Asia/Karachi'

/**
 * Hard cap on how many conversations one bulk call may touch. The
 * "Turn ON for all chats" action is the dangerous one (it pins AI on
 * everywhere), so it takes the most-recently-active rows first and
 * stops here rather than flipping an unbounded account.
 */
export const BULK_AI_CHATS_MAX_ROWS = 500

/** Field writes for turning AI ON for a conversation. */
export function aiAutoreplyOnUpdate(): Record<string, unknown> {
  return {
    ai_autoreply_disabled: false,
    ai_autoreply_override: true,
    assigned_agent_id: null,
    ai_reply_count: 0,
    ai_handoff_summary: null,
  }
}

/**
 * Field writes for turning AI OFF for a conversation. `userId` is only
 * written when `assignToMe` is true (the "Take over" flow) — otherwise
 * the assignment is left exactly as it is.
 */
export function aiAutoreplyOffUpdate(
  userId: string | null,
  assignToMe: boolean,
): Record<string, unknown> {
  const update: Record<string, unknown> = {
    ai_autoreply_disabled: true,
    ai_autoreply_override: false,
  }
  if (assignToMe && userId) update.assigned_agent_id = userId
  return update
}

/**
 * Start of the current calendar day in the account timezone
 * (Asia/Karachi), as a UTC instant — the boundary for "today's
 * messagers". PKT is fixed at UTC+05:00 with no daylight saving, but
 * the offset is still derived from Intl rather than hard-coded, so
 * the maths stays right if the zone ever changes.
 */
export function startOfTodayKarachi(now: Date = new Date()): Date {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: ACCOUNT_TIMEZONE,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(now)
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0)
  const year = get('year')
  const month = get('month')
  const day = get('day')

  // Offset of Asia/Karachi at local noon on that day: format the UTC
  // noon instant in the zone and diff it against UTC noon.
  const noonUtc = Date.UTC(year, month - 1, day, 12, 0, 0)
  const noonParts = new Intl.DateTimeFormat('en-US', {
    timeZone: ACCOUNT_TIMEZONE,
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(new Date(noonUtc))
  const noonHour = Number(
    noonParts.find((p) => p.type === 'hour')?.value ?? 12,
  )
  const noonMinute = Number(
    noonParts.find((p) => p.type === 'minute')?.value ?? 0,
  )
  const offsetMs = (noonHour * 60 + noonMinute - 12 * 60) * 60_000
  return new Date(Date.UTC(year, month - 1, day, 0, 0, 0) - offsetMs)
}
