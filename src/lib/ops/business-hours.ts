/**
 * Business hours mode (Phase 6, feature 1).
 *
 * Outside business hours (default 09:00–21:00 PKT, configurable
 * per account) the system sends an auto away reply and the AI
 * follows its existing off-hours rules. This module only decides
 * whether a moment is inside business hours and owns the shared
 * `ops_settings` row — it never sends anything itself.
 *
 * WEBHOOK WIRING (owed, not done here — the webhook route is
 * outside this worker's files): in the inbound-message path,
 * call `getBusinessHoursStatus(supabase, accountId)`; when
 * `within` is false, send the account's away reply (English,
 * from the existing off-hours/auto-reply copy) instead of the
 * normal AI reply. Two lines at the call site; nothing else in
 * this module needs to change.
 *
 * `ops_settings` is shared with auto-close (auto_close_days)
 * and SLA (first_response_minutes); the accessors here are the
 * single read/write path for the whole table.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingTableError } from '@/lib/sales/db';

export interface BusinessHoursConfig {
  enabled: boolean;
  /** "HH:MM" 24-hour local time in `timezone`. */
  start: string;
  /** "HH:MM" 24-hour local time in `timezone`. */
  end: string;
  /** IANA timezone, e.g. "Asia/Karachi". */
  timezone: string;
}

export const DEFAULT_BUSINESS_HOURS: BusinessHoursConfig = {
  enabled: true,
  start: '09:00',
  end: '21:00',
  timezone: 'Asia/Karachi',
};

export interface OpsSettings {
  business_hours: BusinessHoursConfig;
  /** Inactive chats older than this many days are auto-closed. */
  auto_close_days: number;
  /** First-response target in minutes for SLA breach detection. */
  first_response_minutes: number;
}

export const DEFAULT_OPS_SETTINGS: OpsSettings = {
  business_hours: { ...DEFAULT_BUSINESS_HOURS },
  auto_close_days: 30,
  first_response_minutes: 60,
};

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** "HH:MM" -> minutes since midnight, or null when malformed. */
export function parseTimeOfDay(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = TIME_RE.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Minutes since midnight for `date` in `timezone`.
 * Falls back to Asia/Karachi when the timezone is invalid.
 * Handles the "24:xx" hour some runtimes emit at midnight.
 */
export function minutesInTimezone(date: Date, timezone: string): number {
  const zone = isValidTimezone(timezone)
    ? timezone
    : DEFAULT_BUSINESS_HOURS.timezone;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === 'hour') hour = Number(part.value) % 24;
    if (part.type === 'minute') minute = Number(part.value);
  }
  return hour * 60 + minute;
}

/**
 * Pure: is `now` inside business hours?
 *
 * - Disabled mode is always "within" (fail-open: a bad config
 *   never blocks replies).
 * - A malformed start/end falls back to the matching default.
 * - start == end means open 24h; start > end means an overnight
 *   window (e.g. 21:00–09:00).
 * - The end boundary is exclusive: 21:00 sharp is outside
 *   09:00–21:00.
 */
export function isWithinBusinessHours(
  now: Date,
  config: BusinessHoursConfig
): boolean {
  if (!config.enabled) return true;
  const start =
    parseTimeOfDay(config.start) ??
    parseTimeOfDay(DEFAULT_BUSINESS_HOURS.start)!;
  const end =
    parseTimeOfDay(config.end) ?? parseTimeOfDay(DEFAULT_BUSINESS_HOURS.end)!;
  if (start === end) return true;
  const current = minutesInTimezone(now, config.timezone);
  if (start < end) return current >= start && current < end;
  return current >= start || current < end;
}

/** Validate a business-hours payload; returns errors, if any. */
export function validateBusinessHours(
  input: unknown
): { ok: true; config: BusinessHoursConfig } | { ok: false; errors: string[] } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['business_hours must be an object'] };
  }
  const record = input as Record<string, unknown>;
  const errors: string[] = [];
  if (record.enabled !== undefined && typeof record.enabled !== 'boolean') {
    errors.push('business_hours.enabled must be a boolean');
  }
  if (record.start !== undefined && parseTimeOfDay(record.start) === null) {
    errors.push('business_hours.start must be "HH:MM" (24-hour)');
  }
  if (record.end !== undefined && parseTimeOfDay(record.end) === null) {
    errors.push('business_hours.end must be "HH:MM" (24-hour)');
  }
  if (
    record.timezone !== undefined &&
    (typeof record.timezone !== 'string' || !isValidTimezone(record.timezone))
  ) {
    errors.push('business_hours.timezone must be a valid IANA timezone');
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    config: {
      enabled:
        typeof record.enabled === 'boolean'
          ? record.enabled
          : DEFAULT_BUSINESS_HOURS.enabled,
      start:
        typeof record.start === 'string'
          ? record.start
          : DEFAULT_BUSINESS_HOURS.start,
      end:
        typeof record.end === 'string'
          ? record.end
          : DEFAULT_BUSINESS_HOURS.end,
      timezone:
        typeof record.timezone === 'string'
          ? record.timezone
          : DEFAULT_BUSINESS_HOURS.timezone,
    },
  };
}

/** Defensive read of a stored business_hours JSONB value. */
export function normalizeBusinessHours(value: unknown): BusinessHoursConfig {
  const validated = validateBusinessHours(value);
  if (validated.ok) return validated.config;
  return { ...DEFAULT_BUSINESS_HOURS };
}

function normalizeOpsSettings(row: unknown): OpsSettings {
  if (!row || typeof row !== 'object') return { ...DEFAULT_OPS_SETTINGS };
  const record = row as Record<string, unknown>;
  const autoCloseDays =
    typeof record.auto_close_days === 'number' &&
    Number.isInteger(record.auto_close_days) &&
    record.auto_close_days >= 1
      ? record.auto_close_days
      : DEFAULT_OPS_SETTINGS.auto_close_days;
  const firstResponseMinutes =
    typeof record.first_response_minutes === 'number' &&
    Number.isInteger(record.first_response_minutes) &&
    record.first_response_minutes >= 1
      ? record.first_response_minutes
      : DEFAULT_OPS_SETTINGS.first_response_minutes;
  return {
    business_hours: normalizeBusinessHours(record.business_hours),
    auto_close_days: autoCloseDays,
    first_response_minutes: firstResponseMinutes,
  };
}

/** The account's ops settings; defaults before migration 080. */
export async function getOpsSettings(
  supabase: SupabaseClient,
  accountId: string
): Promise<OpsSettings> {
  try {
    const { data, error } = await supabase
      .from('ops_settings')
      .select('business_hours, auto_close_days, first_response_minutes')
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) throw error;
    if (!data) return { ...DEFAULT_OPS_SETTINGS };
    return normalizeOpsSettings(data);
  } catch (error) {
    if (isMissingTableError(error)) return { ...DEFAULT_OPS_SETTINGS };
    throw error;
  }
}

export type OpsSettingsPatch = Partial<
  Pick<OpsSettings, 'auto_close_days' | 'first_response_minutes'>
> & { business_hours?: Partial<BusinessHoursConfig> };

/** Patch the account's ops settings (admin-only at the route). */
export async function updateOpsSettings(
  supabase: SupabaseClient,
  accountId: string,
  patch: OpsSettingsPatch
): Promise<OpsSettings> {
  const current = await getOpsSettings(supabase, accountId);
  const next: OpsSettings = {
    business_hours: { ...current.business_hours, ...patch.business_hours },
    auto_close_days: patch.auto_close_days ?? current.auto_close_days,
    first_response_minutes:
      patch.first_response_minutes ?? current.first_response_minutes,
  };
  const { error } = await supabase.from('ops_settings').upsert(
    {
      account_id: accountId,
      business_hours: next.business_hours,
      auto_close_days: next.auto_close_days,
      first_response_minutes: next.first_response_minutes,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'account_id' }
  );
  if (error) throw new Error(error.message);
  return next;
}

export interface BusinessHoursStatus {
  within: boolean;
  settings: BusinessHoursConfig;
}

/**
 * Whether `now` is inside the account's business hours.
 * This is the helper the webhook calls before deciding between
 * the normal AI reply and the away reply.
 */
export async function getBusinessHoursStatus(
  supabase: SupabaseClient,
  accountId: string,
  now: Date = new Date()
): Promise<BusinessHoursStatus> {
  const settings = await getOpsSettings(supabase, accountId);
  return {
    within: isWithinBusinessHours(now, settings.business_hours),
    settings: settings.business_hours,
  };
}
