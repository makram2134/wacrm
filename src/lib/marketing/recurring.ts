/**
 * Recurring broadcasts — weekly offers materialised by the run-due
 * cron (migration 076, `recurring_broadcasts`).
 *
 * A row says "every <weekday> at <time_of_day> in <timezone>, send
 * <template_name>". `runDueRecurringBroadcasts` turns each due row
 * into a real `broadcasts` row (status `scheduled`, `scheduled_at` =
 * now) and advances `next_run_at` — the existing scheduled-broadcast
 * runner then sends it. No new cron endpoint is needed.
 *
 * Template safety: a run whose template row is missing or not
 * APPROVED is SKIPPED, never sent as plain text. The run is still
 * advanced (so a bad template cannot wedge the schedule) and the
 * skip is reported with a reason.
 *
 * Prices are never invented here — recurring rows carry only a
 * template name; the template's own approved body is what Meta sends.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { supabaseAdmin } from '@/lib/automations/admin-client';
import { isMissingTableError } from '@/lib/sales/db';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import { normalizeStatus } from '@/lib/whatsapp/template-status-normalize';
import type { AudienceConfig } from '@/lib/broadcast-audience';

export const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

export interface RecurringBroadcastRow {
  id: string;
  account_id: string;
  name: string;
  segment_id: string | null;
  audience_filter: AudienceConfig | null;
  template_name: string;
  template_language: string;
  template_variables: unknown;
  weekday: number;
  time_of_day: string;
  timezone: string;
  next_run_at: string | null;
  last_run_at: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface RecurringBroadcastInput {
  name?: unknown;
  segment_id?: unknown;
  audience_filter?: unknown;
  template_name?: unknown;
  template_language?: unknown;
  template_variables?: unknown;
  weekday?: unknown;
  time_of_day?: unknown;
  timezone?: unknown;
  is_active?: unknown;
}

export type ValidateRecurringResult =
  | {
      ok: true;
      value: {
        name: string;
        segment_id: string | null;
        audience_filter: AudienceConfig | null;
        template_name: string;
        template_language: string;
        template_variables: unknown;
        weekday: number;
        time_of_day: string;
        timezone: string;
        is_active: boolean;
      };
    }
  | { ok: false; errors: string[] };

const TIME_OF_DAY_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function asNonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Pure validation for a recurring-broadcast create/update payload.
 * `partial` allows update bodies that only carry the fields changing;
 * `current` supplies the values they fall back to.
 */
export function validateRecurringBroadcast(
  input: RecurringBroadcastInput,
  current?: Partial<RecurringBroadcastRow>
): ValidateRecurringResult {
  const errors: string[] = [];
  const pick = <T>(
    value: T | undefined,
    fallback: T | undefined
  ): T | undefined => (value === undefined ? fallback : value);

  const name = asNonEmptyString(pick(input.name, current?.name));
  if (!name) errors.push('name is required');

  const templateName = asNonEmptyString(
    pick(input.template_name, current?.template_name)
  );
  if (!templateName) errors.push('template_name is required');

  const templateLanguage =
    asNonEmptyString(
      pick(input.template_language, current?.template_language)
    ) || 'en_US';

  const weekdayRaw = pick(input.weekday, current?.weekday);
  const weekday =
    typeof weekdayRaw === 'string' && weekdayRaw !== ''
      ? Number(weekdayRaw)
      : weekdayRaw;
  if (
    typeof weekday !== 'number' ||
    !Number.isInteger(weekday) ||
    weekday < 0 ||
    weekday > 6
  ) {
    errors.push(
      'weekday must be a whole number from 0 (Sunday) to 6 (Saturday)'
    );
  }

  const timeOfDay = asNonEmptyString(
    pick(input.time_of_day, current?.time_of_day)
  );
  if (!TIME_OF_DAY_RE.test(timeOfDay)) {
    errors.push('time_of_day must be HH:MM (24-hour)');
  }

  const timezone =
    asNonEmptyString(pick(input.timezone, current?.timezone)) || 'Asia/Karachi';
  try {
    // Throws on an unknown IANA zone — the only validation available
    // without shipping a zone list.
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    errors.push(`timezone is not a valid IANA timezone: ${timezone}`);
  }

  const segmentIdRaw = pick(input.segment_id, current?.segment_id ?? null);
  const segmentId =
    segmentIdRaw === null || segmentIdRaw === undefined || segmentIdRaw === ''
      ? null
      : typeof segmentIdRaw === 'string'
        ? segmentIdRaw
        : null;
  if (
    segmentIdRaw !== null &&
    segmentIdRaw !== undefined &&
    segmentIdRaw !== '' &&
    segmentId === null
  ) {
    errors.push('segment_id must be a string id or null');
  }

  const audienceFilter = (pick(
    input.audience_filter,
    current?.audience_filter ?? null
  ) ?? null) as AudienceConfig | null;

  const isActiveRaw = pick(input.is_active, current?.is_active ?? true);
  const isActive = Boolean(isActiveRaw);
  if (input.is_active !== undefined && typeof input.is_active !== 'boolean') {
    errors.push('is_active must be a boolean');
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name,
      segment_id: segmentId,
      audience_filter: audienceFilter,
      template_name: templateName,
      template_language: templateLanguage,
      template_variables:
        pick(input.template_variables, current?.template_variables ?? null) ??
        null,
      weekday: weekday as number,
      time_of_day: timeOfDay,
      timezone,
      is_active: isActive,
    },
  };
}

// --- computeNextRun -------------------------------------------------

const WEEKDAY_SHORT = [
  'Sun',
  'Mon',
  'Tue',
  'Wed',
  'Thu',
  'Fri',
  'Sat',
] as const;

function partsInTimezone(
  date: Date,
  timeZone: string
): { year: number; month: number; day: number; weekday: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
  }).formatToParts(date);
  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? '';
  const weekday = WEEKDAY_SHORT.indexOf(
    get('weekday') as (typeof WEEKDAY_SHORT)[number]
  );
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    weekday,
  };
}

/** Offset of `timeZone` at `date`, in ms (wall-clock minus UTC). */
function timezoneOffsetMs(timeZone: string, date: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second')
  );
  return asUtc - date.getTime();
}

/**
 * Interpret a wall-clock time in `timeZone` as an absolute Date.
 * Iterated twice so a DST transition near the target still lands
 * (Asia/Karachi has no DST, but the helper stays correct generally).
 */
function zonedWallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): Date {
  let guess = Date.UTC(year, month - 1, day, hour, minute);
  for (let i = 0; i < 2; i++) {
    guess =
      Date.UTC(year, month - 1, day, hour, minute) -
      timezoneOffsetMs(timeZone, new Date(guess));
  }
  return new Date(guess);
}

/**
 * The next occurrence of `weekday` (0 = Sunday .. 6 = Saturday) at
 * `timeOfDay` ("HH:MM") in `timezone`, strictly after `from`.
 * Same-day counts when the time is still ahead; an exact match or a
 * past time rolls to next week.
 */
export function computeNextRun(
  weekday: number,
  timeOfDay: string,
  timezone: string,
  from: Date = new Date()
): Date {
  const [hour, minute] = timeOfDay.split(':').map(Number);
  const current = partsInTimezone(from, timezone);
  const deltaDays = (weekday - current.weekday + 7) % 7;
  // Date.UTC normalises overflow, so adding days across a month
  // boundary needs no calendar maths.
  const base = Date.UTC(
    current.year,
    current.month - 1,
    current.day + deltaDays
  );
  const target = new Date(base);
  let candidate = zonedWallTimeToUtc(
    target.getUTCFullYear(),
    target.getUTCMonth() + 1,
    target.getUTCDate(),
    hour,
    minute,
    timezone
  );
  if (candidate.getTime() <= from.getTime()) {
    const nextWeek = new Date(base + 7 * 24 * 60 * 60 * 1000);
    candidate = zonedWallTimeToUtc(
      nextWeek.getUTCFullYear(),
      nextWeek.getUTCMonth() + 1,
      nextWeek.getUTCDate(),
      hour,
      minute,
      timezone
    );
  }
  return candidate;
}

// --- runDueRecurringBroadcasts --------------------------------------

export interface RecurringRunSummary {
  processed: number;
  created: number;
  skipped: { id: string; reason: string }[];
}

/**
 * Materialise every due active recurring broadcast into a `broadcasts`
 * row (status `scheduled`, `scheduled_at` = now) and advance its
 * `next_run_at` past now. A missing `recurring_broadcasts` table
 * (migration 076 not applied) is an empty run, never a throw.
 *
 * `db` defaults to the service-role client — the run-due cron calls
 * this with no arguments. Tests pass a fake.
 */
export async function runDueRecurringBroadcasts(
  db: SupabaseClient = supabaseAdmin()
): Promise<RecurringRunSummary> {
  const now = new Date();
  const nowIso = now.toISOString();
  const summary: RecurringRunSummary = {
    processed: 0,
    created: 0,
    skipped: [],
  };

  let rows: RecurringBroadcastRow[] | null;
  try {
    const { data, error } = await db
      .from('recurring_broadcasts')
      .select('*')
      .eq('is_active', true)
      .lte('next_run_at', nowIso)
      .order('next_run_at', { ascending: true });
    if (error) {
      if (isMissingTableError(error)) return summary;
      throw new Error(error.message);
    }
    rows = (data ?? []) as RecurringBroadcastRow[];
  } catch (err) {
    if (isMissingTableError(err)) return summary;
    throw err;
  }

  for (const row of rows) {
    summary.processed += 1;
    const advance = async () => {
      const nextRun = computeNextRun(
        row.weekday,
        row.time_of_day,
        row.timezone || 'Asia/Karachi',
        new Date(now.getTime() + 60_000)
      );
      await db
        .from('recurring_broadcasts')
        .update({
          last_run_at: nowIso,
          next_run_at: nextRun.toISOString(),
          updated_at: nowIso,
        })
        .eq('id', row.id);
    };
    const skip = async (reason: string) => {
      await advance();
      summary.skipped.push({ id: row.id, reason });
    };

    // Approved template required — never send as plain text.
    const resolved = await resolveTemplateRow(
      db,
      row.account_id,
      row.template_name,
      row.template_language
    );
    if (resolved.malformed) {
      await skip(`template ${row.template_name} has a malformed local row`);
      continue;
    }
    if (!resolved.row) {
      await skip(
        `template ${row.template_name} (${row.template_language}) not found for this account`
      );
      continue;
    }
    if (normalizeStatus(resolved.row.status ?? '') !== 'APPROVED') {
      await skip(
        `template ${row.template_name} is ${resolved.row.status ?? 'unknown'}, not APPROVED`
      );
      continue;
    }

    const { data: accountRows, error: accountError } = await db
      .from('accounts')
      .select('owner_user_id')
      .eq('id', row.account_id)
      .single();
    if (accountError || !accountRows) {
      await skip(`account ${row.account_id} not found`);
      continue;
    }
    const ownerUserId = (accountRows as { owner_user_id: string })
      .owner_user_id;

    const audienceFilter: AudienceConfig = row.segment_id
      ? { type: 'segment', segmentId: row.segment_id }
      : (row.audience_filter ?? { type: 'all' });
    const runDate = nowIso.slice(0, 10);

    const { error: insertError } = await db.from('broadcasts').insert({
      account_id: row.account_id,
      user_id: ownerUserId,
      name: `${row.name} — ${runDate}`,
      template_name: row.template_name,
      template_language: row.template_language,
      template_variables: row.template_variables ?? {},
      audience_filter: audienceFilter,
      scheduled_at: nowIso,
      status: 'scheduled',
      total_recipients: 0,
      sent_count: 0,
      delivered_count: 0,
      read_count: 0,
      replied_count: 0,
      failed_count: 0,
    });
    if (insertError) {
      await skip(`could not create broadcast: ${insertError.message}`);
      continue;
    }

    await advance();
    summary.created += 1;
  }

  return summary;
}
