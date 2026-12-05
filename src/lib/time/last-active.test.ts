import { describe, it, expect } from 'vitest';
import { formatLastActive } from './last-active';

const NOW = new Date('2026-12-05T16:00:00+05:00').getTime();

describe('formatLastActive', () => {
  it('returns empty for missing or invalid dates', () => {
    expect(formatLastActive(null, NOW)).toBe('');
    expect(formatLastActive(undefined, NOW)).toBe('');
    expect(formatLastActive('not-a-date', NOW)).toBe('');
  });

  it('says abhi for just now and future dates', () => {
    expect(formatLastActive(new Date(NOW - 5_000), NOW)).toBe('abhi');
    expect(formatLastActive(new Date(NOW + 60_000), NOW)).toBe('abhi');
  });

  it('formats seconds, minutes and hours in Roman Urdu', () => {
    expect(formatLastActive(new Date(NOW - 30_000), NOW)).toBe(
      '30 second pehle'
    );
    expect(formatLastActive(new Date(NOW - 5 * 60_000), NOW)).toBe(
      '5 minute pehle'
    );
    expect(formatLastActive(new Date(NOW - 2 * 60 * 60_000), NOW)).toBe(
      '2 ghante pehle'
    );
  });

  it('formats days, weeks, months and years', () => {
    expect(formatLastActive(new Date(NOW - 3 * 24 * 60 * 60_000), NOW)).toBe(
      '3 din pehle'
    );
    expect(formatLastActive(new Date(NOW - 14 * 24 * 60 * 60_000), NOW)).toBe(
      '2 hafte pehle'
    );
    expect(formatLastActive(new Date(NOW - 60 * 24 * 60 * 60_000), NOW)).toBe(
      '2 mahine pehle'
    );
    expect(formatLastActive(new Date(NOW - 400 * 24 * 60 * 60_000), NOW)).toBe(
      '1 saal pehle'
    );
  });

  it('accepts ISO strings', () => {
    expect(formatLastActive(new Date(NOW - 60_000).toISOString(), NOW)).toBe(
      '1 minute pehle'
    );
  });
});
