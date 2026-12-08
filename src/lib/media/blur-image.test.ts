import { describe, expect, it } from 'vitest';
import {
  downloadBlurredPaymentScreenshot,
  mergeBoxes,
  normalizeBoxes,
} from './blur-image';
import type { Message } from '@/types';

function paymentMessage(): Message {
  return {
    id: 'msg-1',
    conversation_id: 'conv-1',
    sender_type: 'customer',
    content_type: 'image',
    media_url: 'https://example.test/shot.jpg',
    media_type: 'image/jpeg',
    status: 'delivered',
    created_at: '2026-12-08T00:00:00.000Z',
  };
}

describe('downloadBlurredPaymentScreenshot — orchestration', () => {
  it('downloads nothing when locate finds no number', async () => {
    const outcome = await downloadBlurredPaymentScreenshot(
      paymentMessage(),
      {
        loadBlob: async () => new Blob(['bytes'], { type: 'image/jpeg' }),
        locate: async () => ({
          boxes: [],
          numbers: [],
          minConfidence: null,
          noneFound: true,
        }),
        saveBlob: () => {
          throw new Error('must not save');
        },
      },
    );
    expect(outcome).toEqual({ status: 'no_number_found' });
  });

  it('downloads nothing when locate fails', async () => {
    const outcome = await downloadBlurredPaymentScreenshot(
      paymentMessage(),
      {
        loadBlob: async () => new Blob(['bytes'], { type: 'image/jpeg' }),
        locate: async () => {
          throw new Error('locate down');
        },
        saveBlob: () => {
          throw new Error('must not save');
        },
      },
    );
    expect(outcome).toEqual({ status: 'locate_failed' });
  });

  it('fails when the message has no attachment', async () => {
    const outcome = await downloadBlurredPaymentScreenshot({
      ...paymentMessage(),
      media_url: undefined,
    });
    expect(outcome.status).toBe('failed');
  });
});

describe('normalizeBoxes', () => {
  it('converts 0–1000 boxes to pixels with padding and clamping', () => {
    const out = normalizeBoxes(
      [{ x_min: 100, y_min: 200, x_max: 400, y_max: 260 }],
      1000,
      1000,
    );
    expect(out).toHaveLength(1);
    // 24 units of padding each side: x 76..424, y 176..284.
    expect(out[0]).toEqual({ x: 76, y: 176, width: 348, height: 108 });
  });

  it('clamps boxes that run off the image edge', () => {
    const out = normalizeBoxes(
      [{ x_min: 950, y_min: 950, x_max: 1000, y_max: 1000 }],
      1000,
      1000,
    );
    expect(out).toHaveLength(1);
    expect(out[0].x + out[0].width).toBeLessThanOrEqual(1000);
    expect(out[0].y + out[0].height).toBeLessThanOrEqual(1000);
  });

  it('drops boxes that collapse below the minimum size', () => {
    const out = normalizeBoxes(
      [{ x_min: 500, y_min: 500, x_max: 501, y_max: 501 }],
      100,
      100,
    );
    expect(out).toEqual([]);
  });
});

describe('mergeBoxes', () => {
  it('merges overlapping boxes into one', () => {
    const out = mergeBoxes([
      { x: 0, y: 0, width: 100, height: 50 },
      { x: 80, y: 10, width: 100, height: 50 },
      { x: 500, y: 500, width: 40, height: 40 },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ x: 0, y: 0, width: 180, height: 60 });
    expect(out[1]).toEqual({ x: 500, y: 500, width: 40, height: 40 });
  });

  it('leaves disjoint boxes alone', () => {
    const out = mergeBoxes([
      { x: 0, y: 0, width: 10, height: 10 },
      { x: 100, y: 100, width: 10, height: 10 },
    ]);
    expect(out).toHaveLength(2);
  });
});
