import { describe, it, expect } from 'vitest';

import {
  canChangeShift,
  DEFAULT_SHIFT_STATUS,
  isShiftStatus,
} from './shift-status';

describe('isShiftStatus', () => {
  it('accepts the three statuses', () => {
    expect(isShiftStatus('available')).toBe(true);
    expect(isShiftStatus('busy')).toBe(true);
    expect(isShiftStatus('offline')).toBe(true);
  });

  it('rejects anything else', () => {
    expect(isShiftStatus('away')).toBe(false);
    expect(isShiftStatus('')).toBe(false);
    expect(isShiftStatus(null)).toBe(false);
    expect(isShiftStatus(1)).toBe(false);
  });

  it('defaults members with no row to available', () => {
    expect(DEFAULT_SHIFT_STATUS).toBe('available');
  });
});

describe('canChangeShift', () => {
  it('lets anyone agent+ change their own status', () => {
    expect(canChangeShift('owner', 'me', 'me')).toBe(true);
    expect(canChangeShift('admin', 'me', 'me')).toBe(true);
    expect(canChangeShift('agent', 'me', 'me')).toBe(true);
  });

  it('lets only owner/admin change someone else', () => {
    expect(canChangeShift('owner', 'me', 'other')).toBe(true);
    expect(canChangeShift('admin', 'me', 'other')).toBe(true);
    expect(canChangeShift('agent', 'me', 'other')).toBe(false);
  });

  it('never lets a viewer change any status', () => {
    expect(canChangeShift('viewer', 'me', 'me')).toBe(false);
    expect(canChangeShift('viewer', 'me', 'other')).toBe(false);
  });
});
