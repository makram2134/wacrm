/**
 * Per-conversation snooze (feature 9) — pure time helpers.
 *
 * Options: 1 hour, 3 hours, or tomorrow 09:00 Asia/Karachi.
 * PKT is UTC+5 with no daylight saving, so tomorrow 09:00 PKT is
 * always 04:00 UTC on the next Karachi calendar day.
 *
 * Everything here is pure (no DB, no I/O) so it can be unit-tested
 * and shared between the API route and the inbox list.
 */

export const SNOOZE_TIMEZONE = 'Asia/Karachi';

/** Tomorrow 09:00 PKT expressed as a UTC hour (PKT = UTC+5, no DST). */
const TOMORROW_HOUR_UTC = 4;

export type SnoozeOption = '1h' | '3h' | 'tomorrow';

const HOUR_MS = 60 * 60 * 1000;

interface KarachiDateParts {
  year: number;
  month: number; // 1-12
  day: number;
}

const karachiDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: SNOOZE_TIMEZONE,
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
});

function karachiDateParts(date: Date): KarachiDateParts {
  const parts = karachiDateFormatter.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
  };
}

/**
 * The instant a snooze of `option` (taken at `now`) ends, as an ISO
 * string. 'tomorrow' is always the NEXT Karachi calendar day at
 * 09:00 PKT — even when `now` is 08:00 (so +25h) or 23:30 PKT.
 */
export function computeSnoozeUntil(
  option: SnoozeOption,
  now: Date = new Date(),
): string {
  if (option === '1h') {
    return new Date(now.getTime() + HOUR_MS).toISOString();
  }
  if (option === '3h') {
    return new Date(now.getTime() + 3 * HOUR_MS).toISOString();
  }
  const { year, month, day } = karachiDateParts(now);
  // Date.UTC normalises overflow, so d+1 rolls month/year boundaries.
  return new Date(
    Date.UTC(year, month - 1, day + 1, TOMORROW_HOUR_UTC, 0, 0),
  ).toISOString();
}

/** True when `snoozeUntil` is a valid timestamp still in the future. */
export function isSnoozed(
  snoozeUntil: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!snoozeUntil) return false;
  const t = Date.parse(snoozeUntil);
  return Number.isFinite(t) && t > now;
}

/**
 * True when a snooze was set and its deadline has passed — the chat
 * should reappear in the main list.
 */
export function isDue(
  snoozeUntil: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!snoozeUntil) return false;
  const t = Date.parse(snoozeUntil);
  return Number.isFinite(t) && t <= now;
}

export interface SnoozeUntilDescription {
  /** Whether the deadline falls today, tomorrow, or later (Karachi days). */
  day: 'today' | 'tomorrow' | 'other';
  /** HH:MM (24h) in Asia/Karachi, e.g. "09:00". */
  time: string;
  /** Short date in Asia/Karachi, e.g. "10 Dec" (used only for `other`). */
  date: string;
}

const karachiTimeFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: SNOOZE_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const karachiShortDateFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: SNOOZE_TIMEZONE,
  day: 'numeric',
  month: 'short',
});

/**
 * Split a snooze deadline into a day bucket + Karachi time/date for
 * the badge. Returns null for an invalid timestamp.
 */
export function describeSnoozeUntil(
  snoozeUntil: string,
  now: Date = new Date(),
): SnoozeUntilDescription | null {
  const target = new Date(Date.parse(snoozeUntil));
  if (Number.isNaN(target.getTime())) return null;

  const n = karachiDateParts(now);
  const u = karachiDateParts(target);
  const dayDiff =
    (Date.UTC(u.year, u.month - 1, u.day) -
      Date.UTC(n.year, n.month - 1, n.day)) /
    (24 * HOUR_MS);

  return {
    day: dayDiff === 0 ? 'today' : dayDiff === 1 ? 'tomorrow' : 'other',
    time: karachiTimeFormatter.format(target),
    date: karachiShortDateFormatter.format(target),
  };
}
