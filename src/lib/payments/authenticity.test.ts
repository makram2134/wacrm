import { describe, it, expect } from 'vitest';
import { assessAuthenticity, lastNineDigits } from './authenticity';

describe('lastNineDigits', () => {
  it('matches a local and an international spelling of one number', () => {
    expect(lastNineDigits('03211234567')).toBe('211234567');
    expect(lastNineDigits('+923211234567')).toBe('211234567');
  });

  it('returns null for short or missing numbers', () => {
    expect(lastNineDigits('12345')).toBeNull();
    expect(lastNineDigits(null)).toBeNull();
    expect(lastNineDigits('')).toBeNull();
  });
});

describe('assessAuthenticity', () => {
  const BASE = {
    amountRs: 150,
    orderAmountDueRs: 150,
    senderNumber: '03211234567',
    contactPhone: '+923211234567',
    isDuplicate: false,
  };

  it('is consistent when amount, sender and reuse all check out', () => {
    const result = assessAuthenticity(BASE);
    expect(result.verdict).toBe('consistent');
    expect(result.checks.map((c) => [c.name, c.passed])).toEqual([
      ['amount_matches', true],
      ['sender_matches', true],
      ['not_duplicate', true],
    ]);
  });

  it('allows a Rs 1 rounding difference on the amount', () => {
    expect(assessAuthenticity({ ...BASE, amountRs: 151 }).verdict).toBe(
      'consistent'
    );
    expect(assessAuthenticity({ ...BASE, amountRs: 149 }).verdict).toBe(
      'consistent'
    );
  });

  it('is inconsistent when the amount does not match', () => {
    const result = assessAuthenticity({ ...BASE, amountRs: 200 });
    expect(result.verdict).toBe('inconsistent');
    expect(result.checks.find((c) => c.name === 'amount_matches')?.passed).toBe(
      false
    );
  });

  it('is inconsistent when the sender number does not match the contact', () => {
    const result = assessAuthenticity({
      ...BASE,
      senderNumber: '03009876543',
    });
    expect(result.verdict).toBe('inconsistent');
    expect(result.checks.find((c) => c.name === 'sender_matches')?.passed).toBe(
      false
    );
  });

  it('is unknown when vision gave neither an amount nor a sender number', () => {
    const result = assessAuthenticity({
      ...BASE,
      amountRs: null,
      senderNumber: null,
    });
    expect(result.verdict).toBe('unknown');
    // Only the duplicate check could run.
    expect(result.checks.map((c) => c.name)).toEqual(['not_duplicate']);
  });

  it('skips the sender check when the contact has no phone (BSUID-only)', () => {
    const result = assessAuthenticity({ ...BASE, contactPhone: null });
    expect(result.verdict).toBe('consistent');
    expect(result.checks.map((c) => c.name)).toEqual([
      'amount_matches',
      'not_duplicate',
    ]);
  });

  it('skips the amount check when there is no open order', () => {
    const result = assessAuthenticity({ ...BASE, orderAmountDueRs: null });
    expect(result.verdict).toBe('consistent');
    expect(result.checks.map((c) => c.name)).toEqual([
      'sender_matches',
      'not_duplicate',
    ]);
  });

  it('fails the duplicate check when the screenshot was reused', () => {
    const result = assessAuthenticity({ ...BASE, isDuplicate: true });
    expect(result.checks.find((c) => c.name === 'not_duplicate')?.passed).toBe(
      false
    );
  });

  it('never returns a genuineness verdict', () => {
    // The only verdicts are consistent / inconsistent / unknown —
    // "genuine" is not a possible outcome: true forensic
    // verification of a screenshot is NOT possible.
    const result = assessAuthenticity(BASE);
    expect(['consistent', 'inconsistent', 'unknown']).toContain(result.verdict);
    expect(result.verdict).not.toBe('genuine');
  });
});
