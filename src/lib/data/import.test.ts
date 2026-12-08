import { describe, it, expect } from 'vitest';

import {
  normalizePhone,
  parseContactsCsv,
  parseCsvLine,
  validateContactRow,
  validateContactsCsv,
} from './import';

describe('parseCsvLine', () => {
  it('splits plain cells', () => {
    expect(parseCsvLine('a,b,c')).toEqual(['a', 'b', 'c']);
  });

  it('honors quoted cells with commas and doubled quotes', () => {
    expect(parseCsvLine('"Smith, John",+923001234567,"say ""hi"""')).toEqual([
      'Smith, John',
      '+923001234567',
      'say "hi"',
    ]);
  });
});

describe('parseContactsCsv', () => {
  it('parses rows with a header and reports line numbers', () => {
    const parsed = parseContactsCsv(
      'name,phone,email,company\nAli,+923001234567,ali@example.com,Acme\nSara,03001234567,,'
    );
    expect(parsed.error).toBe(null);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toEqual({
      line: 2,
      name: 'Ali',
      phone: '+923001234567',
      email: 'ali@example.com',
      company: 'Acme',
    });
    expect(parsed.rows[1].line).toBe(3);
  });

  it('is case-insensitive on headers and ignores extra columns', () => {
    const parsed = parseContactsCsv('Name,Phone,Notes\nAli,03001234567,hi');
    expect(parsed.error).toBe(null);
    expect(parsed.rows[0].name).toBe('Ali');
  });

  it('errors on an empty file and on a missing phone column', () => {
    expect(parseContactsCsv('').error).toBe('CSV file is empty');
    expect(parseContactsCsv('name,email\nAli,a@b.com').error).toBe(
      'CSV header must include a "phone" column'
    );
  });

  it('rejects files over the row cap', () => {
    const big =
      'phone\n' + Array.from({ length: 1001 }, (_, i) => `0300000${i}`).join('\n');
    expect(parseContactsCsv(big).error).toContain('limit is 1000');
  });
});

describe('normalizePhone', () => {
  it('keeps digits only', () => {
    expect(normalizePhone('+92 300-123 4567')).toBe('923001234567');
  });
});

describe('validateContactRow', () => {
  it('accepts a row with a valid phone', () => {
    const result = validateContactRow({
      line: 2,
      name: 'Ali',
      phone: '+92 300 1234567',
      email: '',
      company: '',
    });
    expect(result.ok).toBe(true);
    expect(result.phone_normalized).toBe('923001234567');
  });

  it('rejects a missing phone, a too-short phone, and a bad email', () => {
    expect(
      validateContactRow({ line: 2, name: '', phone: '', email: '', company: '' })
        .error
    ).toBe('phone is required');
    expect(
      validateContactRow({ line: 2, name: '', phone: '123', email: '', company: '' })
        .error
    ).toBe('phone looks too short');
    expect(
      validateContactRow({
        line: 2,
        name: '',
        phone: '03001234567',
        email: 'not-an-email',
        company: '',
      }).error
    ).toBe('email is not a valid email address');
  });
});

describe('validateContactsCsv', () => {
  it('returns per-row ok/error results', () => {
    const result = validateContactsCsv(
      'name,phone,email\nAli,03001234567,ali@example.com\nBad,,x\n'
    );
    expect(result.error).toBe(null);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0].ok).toBe(true);
    expect(result.rows[1].ok).toBe(false);
    expect(result.rows[1].error).toBe('phone is required');
  });
});
