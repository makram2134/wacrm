import { describe, expect, it, vi } from 'vitest';
import {
  blurAndVerify,
  blurOutcomeToast,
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
  it('downloads nothing when locate finds no number and no name', async () => {
    const outcome = await downloadBlurredPaymentScreenshot(
      paymentMessage(),
      {
        loadBlob: async () => new Blob(['bytes'], { type: 'image/jpeg' }),
        locate: async () => ({
          boxes: [],
          numbers: [],
          names: [],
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

  // The dynamic `import('./filename')` on the save path is slow to
  // transform under a loaded worker (~3s alone); the timeout below
  // covers it without weakening the assertions.
  it('downloads the blurred bytes when numbers and a sender name are located and verified', async () => {
    const saved: Blob[] = [];
    const seenNames: string[][] = [];
    const blurredBoxes: { x_min: number; y_min: number; x_max: number; y_max: number }[][] = [];
    const outcome = await downloadBlurredPaymentScreenshot(
      paymentMessage(),
      {
        loadBlob: async () => new Blob(['bytes'], { type: 'image/jpeg' }),
        locate: async () => ({
          boxes: [
            { x_min: 100, y_min: 200, x_max: 400, y_max: 260 },
            { x_min: 100, y_min: 400, x_max: 400, y_max: 460 },
          ],
          numbers: ['03123456789'],
          names: ['NAIMAT ULLAH'],
          minConfidence: 0.85,
          noneFound: false,
        }),
        // The canvas blur needs a browser; the stub stands in for it
        // so the orchestration (locate → blur → verify → save) is
        // exercised in node.
        blur: async (blob, boxes) => {
          blurredBoxes.push(boxes);
          return blob;
        },
        verify: async (_blob, blurredNames) => {
          seenNames.push(blurredNames ?? []);
          return { verified: true, numbersFound: [], namesFound: [] };
        },
        saveBlob: (blob) => {
          saved.push(blob);
        },
      },
    );
    expect(outcome).toEqual({
      status: 'downloaded',
      numbersBlurred: 1,
      namesBlurred: 1,
    });
    expect(saved).toHaveLength(1);
    // Both the number box and the sender-name box reach the blur step.
    expect(blurredBoxes).toEqual([
      [
        { x_min: 100, y_min: 200, x_max: 400, y_max: 260 },
        { x_min: 100, y_min: 400, x_max: 400, y_max: 460 },
      ],
    ]);
    // The located sender name is handed to verify, so the re-read
    // can tell a still-readable blurred name from the visible
    // recipient name.
    expect(seenNames).toEqual([['NAIMAT ULLAH']]);
  }, 15000);

  it('downloads nothing when a sender name is still readable after blur', async () => {
    const outcome = await downloadBlurredPaymentScreenshot(
      paymentMessage(),
      {
        loadBlob: async () => new Blob(['bytes'], { type: 'image/jpeg' }),
        locate: async () => ({
          boxes: [
            { x_min: 100, y_min: 400, x_max: 400, y_max: 460 },
          ],
          numbers: [],
          names: ['NAIMAT ULLAH'],
          minConfidence: 0.9,
          noneFound: false,
        }),
        blur: async (blob) => blob,
        verify: async () => ({
          verified: false,
          numbersFound: [],
          namesFound: ['NAIMAT ULLAH'],
        }),
        saveBlob: () => {
          throw new Error('must not save');
        },
      },
    );
    expect(outcome).toEqual({
      status: 'not_verified',
      numbersFound: [],
      namesFound: ['NAIMAT ULLAH'],
    });
  });

  it('reports verify_failed — not not_verified — when the re-read errors twice', async () => {
    const outcome = await downloadBlurredPaymentScreenshot(
      paymentMessage(),
      {
        loadBlob: async () => new Blob(['bytes'], { type: 'image/jpeg' }),
        locate: async () => ({
          boxes: [
            { x_min: 100, y_min: 400, x_max: 400, y_max: 460 },
          ],
          numbers: [],
          names: ['NAIMAT ULLAH'],
          minConfidence: 0.9,
          noneFound: false,
        }),
        blur: async (blob) => blob,
        verify: async () => {
          throw new Error('Verify failed (HTTP 429).');
        },
        verifyRetryDelayMs: 0,
        saveBlob: () => {
          throw new Error('must not save');
        },
      },
    );
    expect(outcome).toEqual({
      status: 'verify_failed',
      error: 'Verify failed (HTTP 429).',
    });
    expect(blurOutcomeToast(outcome)).toEqual({
      kind: 'error',
      key: 'blurVerifyFailed',
    });
  });

  it('downloads with the number-only toast when no name was located', async () => {
    const outcome = await downloadBlurredPaymentScreenshot(
      paymentMessage(),
      {
        loadBlob: async () => new Blob(['bytes'], { type: 'image/jpeg' }),
        locate: async () => ({
          boxes: [
            { x_min: 100, y_min: 200, x_max: 400, y_max: 260 },
          ],
          numbers: ['03123456789'],
          names: [],
          minConfidence: 0.9,
          noneFound: false,
        }),
        blur: async (blob) => blob,
        verify: async () => ({
          verified: true,
          numbersFound: [],
          namesFound: [],
        }),
        saveBlob: () => {},
      },
    );
    expect(outcome).toEqual({
      status: 'downloaded',
      numbersBlurred: 1,
      namesBlurred: 0,
    });
    expect(blurOutcomeToast(outcome)).toEqual({
      kind: 'success',
      key: 'blurDownloaded',
    });
  }, 15000);
});

describe('blurOutcomeToast', () => {
  it('uses the name toast when a sender name was blurred', () => {
    expect(
      blurOutcomeToast({
        status: 'downloaded',
        numbersBlurred: 1,
        namesBlurred: 1,
      }),
    ).toEqual({ kind: 'success', key: 'blurDownloadedWithName' });
  });

  it('uses the number-only toast when no name was blurred', () => {
    expect(
      blurOutcomeToast({
        status: 'downloaded',
        numbersBlurred: 1,
        namesBlurred: 0,
      }),
    ).toEqual({ kind: 'success', key: 'blurDownloaded' });
  });

  it('maps not_verified to the blurNotVerified key', () => {
    expect(
      blurOutcomeToast({
        status: 'not_verified',
        numbersFound: [],
        namesFound: ['NAIMAT ULLAH'],
      }),
    ).toEqual({ kind: 'error', key: 'blurNotVerified' });
  });

  it('maps verify_failed to the blurVerifyFailed key — a failed re-read is not "still readable"', () => {
    expect(
      blurOutcomeToast({
        status: 'verify_failed',
        error: 'Verify failed (HTTP 429).',
      }),
    ).toEqual({ kind: 'error', key: 'blurVerifyFailed' });
  });
});

describe('blurAndVerify', () => {
  it('passes the blurred names through to verify', async () => {
    const verify = vi.fn().mockResolvedValue({
      verified: true,
      numbersFound: [],
      namesFound: [],
    });
    const result = await blurAndVerify(
      new Blob(['bytes'], { type: 'image/jpeg' }),
      [{ x_min: 100, y_min: 400, x_max: 400, y_max: 460 }],
      verify,
      ['NAIMAT ULLAH'],
      async (blob) => blob,
    );
    expect(result.ok).toBe(true);
    expect(verify).toHaveBeenCalledWith(expect.any(Blob), ['NAIMAT ULLAH']);
  });

  it('reports not_verified with the names found when verify fails', async () => {
    const result = await blurAndVerify(
      new Blob(['bytes'], { type: 'image/jpeg' }),
      [{ x_min: 100, y_min: 400, x_max: 400, y_max: 460 }],
      async () => ({
        verified: false,
        numbersFound: [],
        namesFound: ['NAIMAT ULLAH'],
      }),
      ['NAIMAT ULLAH'],
      async (blob) => blob,
    );
    expect(result).toEqual({
      ok: false,
      reason: 'not_verified',
      numbersFound: [],
      namesFound: ['NAIMAT ULLAH'],
    });
  });

  it('reports verify_failed — never not_verified — when the re-read itself errors twice', async () => {
    // live-fail2: the auto path failed live with the "still readable"
    // toast although the locate boxes, the canvas blur and the re-read
    // all verify clean when the calls succeed — the failure was in
    // the verify call, and the old catch-all reported it as
    // not_verified. A throwing verify must surface as verify_failed.
    const verify = vi
      .fn()
      .mockRejectedValueOnce(new Error('Verify failed (HTTP 429).'))
      .mockRejectedValueOnce(new Error('Verify failed (HTTP 429).'));
    const result = await blurAndVerify(
      new Blob(['bytes'], { type: 'image/jpeg' }),
      [{ x_min: 100, y_min: 400, x_max: 400, y_max: 460 }],
      verify,
      ['NAIMAT ULLAH'],
      async (blob) => blob,
      0,
    );
    expect(result).toEqual({
      ok: false,
      reason: 'verify_failed',
      error: 'Verify failed (HTTP 429).',
    });
    // One retry, then give up distinctly.
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('retries a transient verify failure once and succeeds', async () => {
    const verify = vi
      .fn()
      .mockRejectedValueOnce(new Error('Verify failed (HTTP 502).'))
      .mockResolvedValueOnce({
        verified: true,
        numbersFound: [],
        namesFound: [],
      });
    const result = await blurAndVerify(
      new Blob(['bytes'], { type: 'image/jpeg' }),
      [{ x_min: 100, y_min: 400, x_max: 400, y_max: 460 }],
      verify,
      ['NAIMAT ULLAH'],
      async (blob) => blob,
      0,
    );
    expect(result.ok).toBe(true);
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('does not retry a genuine not_verified re-read', async () => {
    const verify = vi.fn().mockResolvedValue({
      verified: false,
      numbersFound: ['03123456789'],
      namesFound: [],
    });
    const result = await blurAndVerify(
      new Blob(['bytes'], { type: 'image/jpeg' }),
      [{ x_min: 100, y_min: 200, x_max: 400, y_max: 260 }],
      verify,
      [],
      async (blob) => blob,
      0,
    );
    expect(result).toEqual({
      ok: false,
      reason: 'not_verified',
      numbersFound: ['03123456789'],
      namesFound: [],
    });
    expect(verify).toHaveBeenCalledTimes(1);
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
