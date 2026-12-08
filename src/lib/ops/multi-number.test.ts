import { describe, it, expect } from 'vitest';

import {
  applyNumberSwitch,
  getActiveNumber,
  hasSecondNumber,
  resolvePrimaryOnRegister,
  validateNumberSwitch,
  validatePhoneNumberSlot,
  type PhoneNumberSlot,
} from './multi-number';

function slot(overrides: Partial<PhoneNumberSlot> = {}): PhoneNumberSlot {
  return {
    id: 'n-1',
    account_id: 'acc-1',
    phone_number_id: 'pn-1',
    display_number: '+92 317 6182553',
    label: 'Main number',
    is_primary: true,
    status: 'active',
    created_at: '2026-12-08T00:00:00Z',
    ...overrides,
  };
}

describe('validatePhoneNumberSlot', () => {
  it('accepts a slot with a Meta id and optional display number', () => {
    expect(
      validatePhoneNumberSlot({ phone_number_id: 'pn-1', label: 'Main' }),
    ).toBeNull();
    expect(
      validatePhoneNumberSlot({
        phone_number_id: 'pn-2',
        display_number: '+92 300 1234567',
        label: 'Second',
      }),
    ).toBeNull();
  });

  it('rejects a missing id, an empty label and a malformed number', () => {
    expect(validatePhoneNumberSlot({ phone_number_id: '' })).toBe(
      'phone_number_id_required',
    );
    expect(
      validatePhoneNumberSlot({ phone_number_id: 'pn-1', label: '   ' }),
    ).toBe('label_required');
    expect(
      validatePhoneNumberSlot({ phone_number_id: 'pn-1', display_number: 'abc' }),
    ).toBe('display_number_invalid');
    expect(
      validatePhoneNumberSlot({ phone_number_id: 'pn-1', display_number: '123' }),
    ).toBe('display_number_invalid');
  });
});

describe('getActiveNumber / hasSecondNumber', () => {
  it('returns null with no numbers — the single-number reality', () => {
    expect(getActiveNumber([])).toBeNull();
    expect(hasSecondNumber([])).toBe(false);
  });

  it('prefers the primary active slot, else the first active one', () => {
    const numbers = [
      slot({ phone_number_id: 'pn-1', is_primary: false }),
      slot({
        id: 'n-2',
        phone_number_id: 'pn-2',
        display_number: '+92 300 1234567',
        label: 'Second',
        is_primary: true,
      }),
    ];
    expect(getActiveNumber(numbers)?.phone_number_id).toBe('pn-2');
    expect(hasSecondNumber(numbers)).toBe(true);
  });

  it('one number is not a second number', () => {
    expect(hasSecondNumber([slot()])).toBe(false);
    expect(getActiveNumber([slot()])?.phone_number_id).toBe('pn-1');
  });

  it('ignores pending/disabled slots', () => {
    const numbers = [
      slot({ status: 'pending' }),
      slot({ id: 'n-2', phone_number_id: 'pn-2', status: 'disabled' }),
    ];
    expect(getActiveNumber(numbers)).toBeNull();
    expect(hasSecondNumber(numbers)).toBe(false);
  });
});

describe('validateNumberSwitch / applyNumberSwitch', () => {
  const numbers = [
    slot(),
    slot({
      id: 'n-2',
      phone_number_id: 'pn-2',
      display_number: '+92 300 1234567',
      label: 'Second',
      is_primary: false,
    }),
  ];

  it('rejects unknown, inactive and already-active targets', () => {
    expect(validateNumberSwitch(numbers, 'pn-9')).toBe('number_not_found');
    expect(
      validateNumberSwitch(
        [slot({ status: 'pending' })],
        'pn-1',
      ),
    ).toBe('number_not_active');
    expect(validateNumberSwitch(numbers, 'pn-1')).toBe('already_active');
    expect(validateNumberSwitch(numbers, 'pn-2')).toBeNull();
  });

  it('moves primary to the target and demotes the old one', () => {
    const next = applyNumberSwitch(numbers, 'pn-2');
    expect(next.find((n) => n.phone_number_id === 'pn-2')?.is_primary).toBe(
      true,
    );
    expect(next.find((n) => n.phone_number_id === 'pn-1')?.is_primary).toBe(
      false,
    );
    // Pure — the input is untouched.
    expect(numbers[0].is_primary).toBe(true);
  });
});

describe('resolvePrimaryOnRegister', () => {
  it('demotes the old primary when the new slot is primary', () => {
    const next = resolvePrimaryOnRegister(
      [slot()],
      slot({ id: 'n-2', phone_number_id: 'pn-2', is_primary: true }),
    );
    expect(next).toHaveLength(2);
    expect(next[0].is_primary).toBe(false);
    expect(next[1].is_primary).toBe(true);
  });

  it('leaves primaries alone when the new slot is not primary', () => {
    const next = resolvePrimaryOnRegister(
      [slot()],
      slot({ id: 'n-2', phone_number_id: 'pn-2', is_primary: false }),
    );
    expect(next[0].is_primary).toBe(true);
    expect(next[1].is_primary).toBe(false);
  });
});
