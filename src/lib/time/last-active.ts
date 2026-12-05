/**
 * "Last active" relative time in Roman Urdu — the format the account
 * owner asked for ("2 ghante pehle", "5 minute pehle").
 *
 * Display-only helper: it formats a timestamp against `now` and
 * never touches the network or the database. Pure + unit-tested.
 *
 * `date` may be a Date, an ISO string, or null/undefined (no activity
 * recorded) — the last case returns an empty string so callers can
 * hide the label.
 */
export function formatLastActive(
  date: Date | string | null | undefined,
  now: Date | number = Date.now()
): string {
  if (!date) return '';
  const then = date instanceof Date ? date.getTime() : Date.parse(date);
  if (!Number.isFinite(then)) return '';
  const nowMs = now instanceof Date ? now.getTime() : now;
  const diffMs = nowMs - then;
  if (diffMs < 0) return 'abhi';
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 10) return 'abhi';
  if (seconds < 60) return `${seconds} second pehle`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute pehle`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ghante pehle`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} din pehle`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks} hafte pehle`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} mahine pehle`;
  const years = Math.floor(days / 365);
  return `${years} saal pehle`;
}
