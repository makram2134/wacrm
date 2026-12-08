import { describe, it, expect, vi } from 'vitest';
import {
  DEFAULT_PAYMENT_SETTINGS,
  defaultPaymentSettings,
  isValidPaymentLink,
  loadPaymentSettings,
  normalizePhoneNumber,
  savePaymentSettings,
  validatePaymentSettings,
} from './settings';

describe('normalizePhoneNumber', () => {
  it('keeps digits and a leading + only', () => {
    expect(normalizePhoneNumber('+92 300-123 4567')).toBe('+923001234567');
    expect(normalizePhoneNumber('0300 1234567')).toBe('03001234567');
    expect(normalizePhoneNumber('(0300) 123-4567')).toBe('03001234567');
  });

  it('returns null for empty or non-string values', () => {
    expect(normalizePhoneNumber('')).toBeNull();
    expect(normalizePhoneNumber('   ')).toBeNull();
    expect(normalizePhoneNumber(null)).toBeNull();
    expect(normalizePhoneNumber(123)).toBeNull();
    expect(normalizePhoneNumber('+')).toBeNull();
  });
});

describe('isValidPaymentLink', () => {
  it('accepts http, https and bare wa.me links', () => {
    expect(isValidPaymentLink('https://example.com/pay')).toBe(true);
    expect(isValidPaymentLink('http://example.com/pay')).toBe(true);
    expect(isValidPaymentLink('wa.me/923001234567')).toBe(true);
    expect(isValidPaymentLink('https://wa.me/923001234567')).toBe(true);
  });

  it('rejects anything else', () => {
    expect(isValidPaymentLink('javascript:alert(1)')).toBe(false);
    expect(isValidPaymentLink('data:text/html,hi')).toBe(false);
    expect(isValidPaymentLink('example.com/pay')).toBe(false);
    expect(isValidPaymentLink('')).toBe(false);
    expect(isValidPaymentLink('ftp://example.com')).toBe(false);
  });
});

describe('validatePaymentSettings', () => {
  it('accepts the defaults', () => {
    expect(validatePaymentSettings(DEFAULT_PAYMENT_SETTINGS)).toEqual({
      ok: true,
      settings: DEFAULT_PAYMENT_SETTINGS,
    });
  });

  it('normalizes phone numbers and trims links', () => {
    const result = validatePaymentSettings({
      jazzcash_number: '+92 300-123 4567',
      easypaisa_number: null,
      jazzcash_link: '  https://wa.me/923001234567  ',
      easypaisa_link: '',
    });
    expect(result).toEqual({
      ok: true,
      settings: {
        jazzcash_number: '+923001234567',
        easypaisa_number: null,
        jazzcash_link: 'https://wa.me/923001234567',
        easypaisa_link: null,
      },
    });
  });

  it('rejects a non-http link with a clear error', () => {
    const result = validatePaymentSettings({
      ...DEFAULT_PAYMENT_SETTINGS,
      jazzcash_link: 'javascript:alert(1)',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain(
        'jazzcash_link must start with http://, https:// or be a wa.me link'
      );
    }
  });

  it('rejects non-string fields and non-object input', () => {
    const result = validatePaymentSettings({
      ...DEFAULT_PAYMENT_SETTINGS,
      easypaisa_number: 123,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain(
        'easypaisa_number must be a string or null'
      );
    }
    expect(validatePaymentSettings(null)).toEqual({
      ok: false,
      errors: ['settings must be an object'],
    });
  });
});

describe('defaultPaymentSettings', () => {
  it('fills in the all-null defaults for an account', () => {
    expect(defaultPaymentSettings('acct-1')).toEqual({
      account_id: 'acct-1',
      ...DEFAULT_PAYMENT_SETTINGS,
    });
  });
});

function fakeDb(result: { data: unknown; error: unknown }) {
  return {
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          maybeSingle: vi.fn(async () => result),
        })),
      })),
    })),
  } as never;
}

describe('loadPaymentSettings', () => {
  it('returns the stored row when it validates', async () => {
    const settings = await loadPaymentSettings(
      fakeDb({
        data: {
          account_id: 'acct-1',
          jazzcash_number: '+92 300 1234567',
          easypaisa_number: null,
          jazzcash_link: 'https://wa.me/923001234567',
          easypaisa_link: null,
          updated_at: '2026-12-08T00:00:00Z',
        },
        error: null,
      }),
      'acct-1'
    );
    expect(settings.jazzcash_number).toBe('+923001234567');
    expect(settings.jazzcash_link).toBe('https://wa.me/923001234567');
  });

  it('fails open to defaults when there is no row', async () => {
    const settings = await loadPaymentSettings(
      fakeDb({ data: null, error: null }),
      'acct-1'
    );
    expect(settings).toEqual(defaultPaymentSettings('acct-1'));
  });

  it('fails open to defaults when the table is missing', async () => {
    const settings = await loadPaymentSettings(
      fakeDb({
        data: null,
        error: { code: '42P01', message: 'relation does not exist' },
      }),
      'acct-1'
    );
    expect(settings).toEqual(defaultPaymentSettings('acct-1'));
  });

  it('fails open to defaults when the stored row is invalid', async () => {
    const settings = await loadPaymentSettings(
      fakeDb({
        data: { jazzcash_link: 'javascript:alert(1)' },
        error: null,
      }),
      'acct-1'
    );
    expect(settings).toEqual(defaultPaymentSettings('acct-1'));
  });
});

describe('savePaymentSettings', () => {
  function saveFakeDb() {
    const upserted: Record<string, unknown>[] = [];
    const db = {
      from: vi.fn((table: string) => {
        if (table !== 'payment_settings')
          throw new Error(`unexpected table ${table}`);
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            })),
          })),
          upsert: vi.fn((row: Record<string, unknown>) => {
            upserted.push(row);
            return {
              select: vi.fn(() => ({
                single: vi.fn(async () => ({ data: row, error: null })),
              })),
            };
          }),
        };
      }),
    } as never;
    return { db, upserted };
  }

  it('validates, merges over current and upserts', async () => {
    const { db, upserted } = saveFakeDb();
    const result = await savePaymentSettings(db, 'acct-1', {
      jazzcash_number: '+92 300-123 4567',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.settings.jazzcash_number).toBe('+923001234567');
      expect(result.settings.easypaisa_number).toBeNull();
    }
    expect(upserted).toHaveLength(1);
    expect(upserted[0]).toMatchObject({
      account_id: 'acct-1',
      jazzcash_number: '+923001234567',
    });
  });

  it('returns validation errors without writing', async () => {
    const { db, upserted } = saveFakeDb();
    const result = await savePaymentSettings(db, 'acct-1', {
      easypaisa_link: 'data:text/html,hi',
    });
    expect(result.ok).toBe(false);
    expect(upserted).toHaveLength(0);
  });
});
