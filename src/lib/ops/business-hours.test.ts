import { describe, it, expect } from 'vitest';

import {
  DEFAULT_BUSINESS_HOURS,
  isWithinBusinessHours,
  minutesInTimezone,
  normalizeBusinessHours,
  parseTimeOfDay,
  validateBusinessHours,
  type BusinessHoursConfig,
} from './business-hours';

function atKarachi(iso: string): Date {
  return new Date(iso);
}

describe('parseTimeOfDay', () => {
  it('parses HH:MM to minutes since midnight', () => {
    expect(parseTimeOfDay('09:00')).toBe(540);
    expect(parseTimeOfDay('21:30')).toBe(1290);
    expect(parseTimeOfDay('00:00')).toBe(0);
    expect(parseTimeOfDay('23:59')).toBe(1439);
  });

  it('rejects malformed values', () => {
    expect(parseTimeOfDay('9:00')).toBeNull();
    expect(parseTimeOfDay('24:00')).toBeNull();
    expect(parseTimeOfDay('09:60')).toBeNull();
    expect(parseTimeOfDay('')).toBeNull();
    expect(parseTimeOfDay(null)).toBeNull();
    expect(parseTimeOfDay(900)).toBeNull();
  });
});

describe('minutesInTimezone', () => {
  it('converts UTC to Asia/Karachi (UTC+5)', () => {
    // 04:00 UTC == 09:00 PKT
    expect(
      minutesInTimezone(atKarachi('2026-12-08T04:00:00Z'), 'Asia/Karachi')
    ).toBe(540);
    // 16:00 UTC == 21:00 PKT
    expect(
      minutesInTimezone(atKarachi('2026-12-08T16:00:00Z'), 'Asia/Karachi')
    ).toBe(1260);
  });

  it('falls back to Karachi for an invalid timezone', () => {
    expect(
      minutesInTimezone(atKarachi('2026-12-08T04:00:00Z'), 'Not/AZone')
    ).toBe(540);
  });
});

describe('isWithinBusinessHours', () => {
  const config: BusinessHoursConfig = { ...DEFAULT_BUSINESS_HOURS };

  it('is within during the day window (PKT)', () => {
    // 10:00 PKT == 05:00 UTC
    expect(
      isWithinBusinessHours(atKarachi('2026-12-08T05:00:00Z'), config)
    ).toBe(true);
    // 20:59 PKT == 15:59 UTC
    expect(
      isWithinBusinessHours(atKarachi('2026-12-08T15:59:00Z'), config)
    ).toBe(true);
  });

  it('is outside before start and at/after end (end exclusive)', () => {
    // 08:59 PKT == 03:59 UTC
    expect(
      isWithinBusinessHours(atKarachi('2026-12-08T03:59:00Z'), config)
    ).toBe(false);
    // 21:00 PKT == 16:00 UTC
    expect(
      isWithinBusinessHours(atKarachi('2026-12-08T16:00:00Z'), config)
    ).toBe(false);
    // 02:00 PKT == 21:00 UTC previous day
    expect(
      isWithinBusinessHours(atKarachi('2026-12-07T21:00:00Z'), config)
    ).toBe(false);
  });

  it('disabled mode is always within', () => {
    const disabled = { ...config, enabled: false };
    expect(
      isWithinBusinessHours(atKarachi('2026-12-07T21:00:00Z'), disabled)
    ).toBe(true);
  });

  it('handles an overnight window', () => {
    const overnight: BusinessHoursConfig = {
      enabled: true,
      start: '21:00',
      end: '09:00',
      timezone: 'Asia/Karachi',
    };
    // 22:00 PKT == 17:00 UTC
    expect(
      isWithinBusinessHours(atKarachi('2026-12-08T17:00:00Z'), overnight)
    ).toBe(true);
    // 08:00 PKT == 03:00 UTC
    expect(
      isWithinBusinessHours(atKarachi('2026-12-08T03:00:00Z'), overnight)
    ).toBe(true);
    // 12:00 PKT == 07:00 UTC
    expect(
      isWithinBusinessHours(atKarachi('2026-12-08T07:00:00Z'), overnight)
    ).toBe(false);
  });

  it('treats start == end as open 24h', () => {
    const allDay: BusinessHoursConfig = {
      enabled: true,
      start: '09:00',
      end: '09:00',
      timezone: 'Asia/Karachi',
    };
    expect(
      isWithinBusinessHours(atKarachi('2026-12-07T21:00:00Z'), allDay)
    ).toBe(true);
  });

  it('falls back to defaults for malformed times', () => {
    const broken: BusinessHoursConfig = {
      enabled: true,
      start: 'nope',
      end: 'also-bad',
      timezone: 'Asia/Karachi',
    };
    expect(
      isWithinBusinessHours(atKarachi('2026-12-08T05:00:00Z'), broken)
    ).toBe(true);
    expect(
      isWithinBusinessHours(atKarachi('2026-12-07T21:00:00Z'), broken)
    ).toBe(false);
  });

  it('respects a configured non-PKT timezone', () => {
    const london: BusinessHoursConfig = {
      enabled: true,
      start: '09:00',
      end: '17:00',
      timezone: 'Europe/London',
    };
    // 10:00 London (GMT in December) == 10:00 UTC
    expect(
      isWithinBusinessHours(atKarachi('2026-12-08T10:00:00Z'), london)
    ).toBe(true);
    // 10:00 UTC == 15:00 PKT, but London 10:00 is inside 09:00-17:00
    // while 18:00 UTC == 18:00 London is outside.
    expect(
      isWithinBusinessHours(atKarachi('2026-12-08T18:00:00Z'), london)
    ).toBe(false);
  });
});

describe('validateBusinessHours', () => {
  it('accepts a full valid config', () => {
    expect(validateBusinessHours({ ...DEFAULT_BUSINESS_HOURS })).toEqual({
      ok: true,
      config: DEFAULT_BUSINESS_HOURS,
    });
  });

  it('fills missing fields from defaults', () => {
    const result = validateBusinessHours({ start: '08:00' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.start).toBe('08:00');
      expect(result.config.end).toBe('21:00');
      expect(result.config.enabled).toBe(true);
    }
  });

  it('rejects bad times and timezones with messages', () => {
    const result = validateBusinessHours({
      start: '25:00',
      timezone: 'Mars/Olympus',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain(
        'business_hours.start must be "HH:MM" (24-hour)'
      );
      expect(result.errors).toContain(
        'business_hours.timezone must be a valid IANA timezone'
      );
    }
  });

  it('rejects a non-object payload', () => {
    expect(validateBusinessHours(null)).toEqual({
      ok: false,
      errors: ['business_hours must be an object'],
    });
  });
});

describe('normalizeBusinessHours', () => {
  it('returns defaults for garbage', () => {
    expect(normalizeBusinessHours(null)).toEqual(DEFAULT_BUSINESS_HOURS);
    expect(normalizeBusinessHours('09:00')).toEqual(DEFAULT_BUSINESS_HOURS);
    expect(normalizeBusinessHours({ start: '99:99' })).toEqual(
      DEFAULT_BUSINESS_HOURS
    );
  });
});
