import { describe, it, expect } from 'vitest';
import { classifyImage } from './classifier';

describe('classifyImage', () => {
  it('vision payment + open order → payment_proof', () => {
    expect(classifyImage({ visionIsPayment: true, hasOpenOrder: true })).toBe(
      'payment_proof'
    );
  });

  it('vision not payment → other (even with an open order)', () => {
    expect(classifyImage({ visionIsPayment: false, hasOpenOrder: true })).toBe(
      'other'
    );
    expect(classifyImage({ visionIsPayment: false, hasOpenOrder: false })).toBe(
      'other'
    );
  });

  it('vision unavailable → unknown', () => {
    expect(classifyImage({ visionIsPayment: null, hasOpenOrder: true })).toBe(
      'unknown'
    );
    expect(classifyImage({ visionIsPayment: null, hasOpenOrder: false })).toBe(
      'unknown'
    );
  });

  it('vision payment but no open order → unknown (nothing to prove)', () => {
    expect(classifyImage({ visionIsPayment: true, hasOpenOrder: false })).toBe(
      'unknown'
    );
  });
});
