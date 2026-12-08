import { describe, it, expect } from 'vitest';
import { isDuplicateAcrossOrders, sha256Hex } from './fraud';

describe('sha256Hex', () => {
  it('hashes the empty buffer to the known SHA-256 digest', () => {
    expect(sha256Hex(Buffer.from([]))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    );
  });

  it('hashes "abc" to the known SHA-256 digest', () => {
    expect(sha256Hex(Buffer.from('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
  });

  it('is deterministic for the same bytes', () => {
    const bytes = Buffer.from([9, 8, 7, 6]);
    expect(sha256Hex(bytes)).toBe(sha256Hex(bytes));
  });
});

describe('isDuplicateAcrossOrders', () => {
  it('is false with no prior proofs', () => {
    expect(isDuplicateAcrossOrders([], 'order-1')).toBe(false);
  });

  it('is true when a prior proof belongs to a different order', () => {
    expect(isDuplicateAcrossOrders(['order-2'], 'order-1')).toBe(true);
  });

  it('is false when the only prior proof is on the same order (re-send)', () => {
    expect(isDuplicateAcrossOrders(['order-1'], 'order-1')).toBe(false);
  });

  it('is false when prior proofs have no order attached', () => {
    expect(isDuplicateAcrossOrders([null], null)).toBe(false);
    expect(isDuplicateAcrossOrders([null], 'order-1')).toBe(false);
  });

  it('is true when a prior proof has an order and the current image has none', () => {
    expect(isDuplicateAcrossOrders(['order-2'], null)).toBe(true);
  });

  it('is true when any one prior proof is on another order', () => {
    expect(
      isDuplicateAcrossOrders(['order-1', null, 'order-3'], 'order-1')
    ).toBe(true);
  });
});
