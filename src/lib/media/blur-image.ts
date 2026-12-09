/**
 * Client-side privacy blur for payment screenshots (AI automation
 * batch, Feature 1).
 *
 * The download flow is client-side already (see `./download.ts`):
 * the bytes are fetched through the blob cache, so the blur runs in
 * the browser with a plain `<canvas>` — no new server dependency.
 *
 * Flow: `downloadBlurredPaymentScreenshot` asks the server to locate
 * the phone numbers AND the sender/customer person name on the image
 * (`POST /api/payments/blur-locate`), blurs those regions, then
 * re-reads the blurred bytes (`POST /api/payments/blur-verify`). The
 * download only happens when the re-read finds no readable number
 * and no readable sender name — the honest bar: never hand the user
 * a file claimed "blurred" when a number or a name is still
 * readable. The recipient/business name is never blurred: it stays
 * visible as proof the payment reached the business. When locate
 * finds nothing (or verification fails), nothing is downloaded and
 * the caller is told to use manual region selection in the image
 * viewer instead.
 *
 * The pure geometry helpers (`normalizeBoxes`, `mergeBoxes`) are
 * exported for tests; the canvas work needs a browser and is not
 * unit-tested here.
 */

import type { Message } from '@/types';

/** A box in normalized 0–1000 coordinates, as the locate route returns. */
export interface NormalizedBox {
  x_min: number;
  y_min: number;
  x_max: number;
  y_max: number;
}

/** The same box in image pixels. */
export interface PixelBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Padding applied around every located box before blurring, in
 * normalized units — Gemini's boxes are approximate, so a tight box
 * can leave the first/last digit readable. 24 units (~2.4% of the
 * image width) absorbs small grounding errors without eating the
 * whole screenshot.
 */
export const BLUR_BOX_PADDING = 24;

/** Minimum box size in pixels — a 1px sliver blurs nothing. */
export const MIN_BLUR_BOX_PX = 8;

/**
 * Delay before the single retry of a failed verify re-read
 * (live-fail2: a transient provider/rate-limit failure on the
 * verify call must not fail the download — the re-read is retried
 * once, then reported as `verify_failed`, never as `not_verified`).
 */
export const VERIFY_RETRY_DELAY_MS = 1500;

/**
 * Convert normalized boxes to pixel boxes for an image of
 * `width` × `height`, padding each side, clamping to the image, and
 * dropping boxes that collapse. Pure.
 */
export function normalizeBoxes(
  boxes: NormalizedBox[],
  width: number,
  height: number,
  padding: number = BLUR_BOX_PADDING,
): PixelBox[] {
  const out: PixelBox[] = [];
  for (const b of boxes) {
    const x = Math.max(
      0,
      Math.floor(((b.x_min - padding) / 1000) * width),
    );
    const y = Math.max(
      0,
      Math.floor(((b.y_min - padding) / 1000) * height),
    );
    const x2 = Math.min(
      width,
      Math.ceil(((b.x_max + padding) / 1000) * width),
    );
    const y2 = Math.min(
      height,
      Math.ceil(((b.y_max + padding) / 1000) * height),
    );
    const w = x2 - x;
    const h = y2 - y;
    if (w < MIN_BLUR_BOX_PX || h < MIN_BLUR_BOX_PX) continue;
    out.push({ x, y, width: w, height: h });
  }
  return out;
}

/**
 * Merge boxes that overlap or touch — blurring the same pixels twice
 * is wasted work, and one merged region reads cleaner. Pure.
 */
export function mergeBoxes(boxes: PixelBox[]): PixelBox[] {
  const sorted = [...boxes].sort((a, b) => a.y - b.y || a.x - b.x);
  const merged: PixelBox[] = [];
  for (const box of sorted) {
    const last = merged[merged.length - 1];
    if (
      last &&
      box.x <= last.x + last.width &&
      box.x + box.width >= last.x &&
      box.y <= last.y + last.height &&
      box.y + box.height >= last.y
    ) {
      const x = Math.min(last.x, box.x);
      const y = Math.min(last.y, box.y);
      const x2 = Math.max(last.x + last.width, box.x + box.width);
      const y2 = Math.max(last.y + last.height, box.y + box.height);
      last.x = x;
      last.y = y;
      last.width = x2 - x;
      last.height = y2 - y;
    } else {
      merged.push({ ...box });
    }
  }
  return merged;
}

/**
 * Blur `boxes` (normalized 0–1000) on an image blob and return the
 * blurred image as a JPEG blob. Browser-only: uses an offscreen
 * canvas and `ctx.filter = 'blur(...)'`. The blur radius scales
 * with the image size so digits stay unreadable on a 4K screenshot
 * as well as a 720p one.
 */
export async function blurImageBlob(
  blob: Blob,
  boxes: NormalizedBox[],
): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D is not available in this browser.');
  ctx.drawImage(bitmap, 0, 0);

  const pixelBoxes = mergeBoxes(
    normalizeBoxes(boxes, bitmap.width, bitmap.height),
  );
  // ~2.5% of the image width, at least 12px: enough to destroy
  // digit shapes at any screenshot resolution.
  const radius = Math.max(12, Math.round(bitmap.width * 0.025));
  for (const box of pixelBoxes) {
    const region = document.createElement('canvas');
    region.width = box.width;
    region.height = box.height;
    const rctx = region.getContext('2d');
    if (!rctx) continue;
    rctx.drawImage(
      canvas,
      box.x,
      box.y,
      box.width,
      box.height,
      0,
      0,
      box.width,
      box.height,
    );
    ctx.save();
    ctx.filter = `blur(${radius}px)`;
    ctx.drawImage(region, box.x, box.y);
    ctx.restore();
    // A second pass over the same region: a single blur can leave
    // high-contrast digit edges faintly legible on dense screenshots.
    ctx.save();
    ctx.filter = `blur(${radius}px)`;
    ctx.drawImage(canvas, box.x, box.y, box.width, box.height, box.x, box.y, box.width, box.height);
    ctx.restore();
  }
  bitmap.close();

  const out = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/jpeg', 0.92),
  );
  if (!out) throw new Error('Could not encode the blurred image.');
  return out;
}

/** What the blur-locate route returns. */
export interface BlurLocateResult {
  boxes: NormalizedBox[];
  numbers: string[];
  /** Sender/customer person names whose boxes are in `boxes`. */
  names: string[];
  /** Lowest confidence among the located numbers and names, or null. */
  minConfidence: number | null;
  noneFound: boolean;
}

/** What the blur-verify route returns. */
export interface BlurVerifyResult {
  verified: boolean;
  numbersFound: string[];
  namesFound: string[];
}

export type BlurDownloadOutcome =
  | {
      status: 'downloaded';
      numbersBlurred: number;
      namesBlurred: number;
    }
  | { status: 'no_number_found' }
  | { status: 'locate_failed' }
  | {
      status: 'not_verified';
      numbersFound: string[];
      namesFound: string[];
    }
  | { status: 'verify_failed'; error: string }
  | { status: 'failed'; error: string };

async function locateBoxes(messageId: string): Promise<BlurLocateResult> {
  const res = await fetch('/api/payments/blur-locate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messageId }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    boxes?: NormalizedBox[];
    numbers?: string[];
    names?: string[];
    minConfidence?: number | null;
    noneFound?: boolean;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(json.error || `Locate failed (HTTP ${res.status}).`);
  }
  return {
    boxes: json.boxes ?? [],
    numbers: json.numbers ?? [],
    names: json.names ?? [],
    minConfidence: json.minConfidence ?? null,
    noneFound: json.noneFound ?? false,
  };
}

async function verifyBlurredImage(
  blob: Blob,
  blurredNames: string[] = [],
): Promise<BlurVerifyResult> {
  const base64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      resolve(result.split(',')[1] ?? '');
    };
    reader.onerror = () => reject(new Error('Could not read the blurred image.'));
    reader.readAsDataURL(blob);
  });
  const res = await fetch('/api/payments/blur-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      imageBase64: base64,
      mimeType: 'image/jpeg',
      blurredNames,
    }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    verified?: boolean;
    numbersFound?: string[];
    namesFound?: string[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(json.error || `Verify failed (HTTP ${res.status}).`);
  }
  return {
    verified: json.verified === true,
    numbersFound: json.numbersFound ?? [],
    namesFound: json.namesFound ?? [],
  };
}

/**
 * Blur `boxes` on `blob` and re-read the result. The shared core of
 * both download paths (auto-located and manual regions): the file
 * only counts as blurred when the re-read finds no readable number
 * and no readable sender name. `blurredNames` is the list of names
 * that were blurred (auto path); the verify route uses it to tell a
 * still-readable blurred name apart from the recipient name, which
 * stays visible on purpose. `blurFn` is injectable for tests — the
 * canvas blur itself needs a browser.
 *
 * A failed re-read is NOT "still readable": when the verify call
 * itself errors (provider 429/5xx, timeout, network), the result is
 * `verify_failed`, never `not_verified` — the toast must not claim
 * the name is readable when the check never ran (live-fail2: the
 * auto path failed live with the "still readable" toast although the
 * locate boxes, the canvas blur and the re-read all verify clean
 * when the calls succeed — the failure was in the verify call, and
 * the old catch-all hid it). The verify call is retried once after
 * `retryDelayMs`: a transient provider/rate-limit failure must not
 * send the agent to manual selection. A genuine re-read that finds
 * readable text is still `not_verified` with the items found, and
 * is never retried — the same blurred bytes would answer the same.
 */
export async function blurAndVerify(
  blob: Blob,
  boxes: NormalizedBox[],
  verify: (
    blob: Blob,
    blurredNames?: string[],
  ) => Promise<BlurVerifyResult> = verifyBlurredImage,
  blurredNames: string[] = [],
  blurFn: (blob: Blob, boxes: NormalizedBox[]) => Promise<Blob> = blurImageBlob,
  retryDelayMs: number = VERIFY_RETRY_DELAY_MS,
): Promise<
  | { ok: true; blob: Blob }
  | {
      ok: false;
      reason: 'not_verified';
      numbersFound: string[];
      namesFound: string[];
    }
  | { ok: false; reason: 'verify_failed'; error: string }
  | { ok: false; reason: 'failed'; error: string }
> {
  try {
    const blurred = await blurFn(blob, boxes);
    let check: BlurVerifyResult;
    try {
      check = await verify(blurred, blurredNames);
    } catch (err) {
      // The re-read itself failed — retry once after a beat, then
      // report it distinctly. This is not "still readable".
      const firstError = err instanceof Error ? err.message : String(err);
      try {
        if (retryDelayMs > 0) {
          await new Promise((resolve) =>
            setTimeout(resolve, retryDelayMs),
          );
        }
        check = await verify(blurred, blurredNames);
      } catch (retryErr) {
        const message =
          retryErr instanceof Error ? retryErr.message : String(retryErr);
        console.warn(
          '[blur] verify re-read failed twice, not reporting as not_verified:',
          firstError,
          '→',
          message,
        );
        return { ok: false, reason: 'verify_failed', error: message };
      }
    }
    if (!check.verified) {
      return {
        ok: false,
        reason: 'not_verified',
        numbersFound: check.numbersFound,
        namesFound: check.namesFound,
      };
    }
    return { ok: true, blob: blurred };
  } catch (err) {
    return {
      ok: false,
      reason: 'failed',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Trigger a browser download of a blob under `filename`. */
export function downloadBlob(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

/** i18n key + toast kind for a blur-download outcome. Pure. */
export function blurOutcomeToast(outcome: BlurDownloadOutcome): {
  kind: 'success' | 'error';
  key: string;
} {
  switch (outcome.status) {
    case 'downloaded':
      return {
        kind: 'success',
        key:
          outcome.namesBlurred > 0
            ? 'blurDownloadedWithName'
            : 'blurDownloaded',
      };
    case 'no_number_found':
      return { kind: 'error', key: 'blurNoNumberFound' };
    case 'locate_failed':
      return { kind: 'error', key: 'blurLocateFailed' };
    case 'not_verified':
      return { kind: 'error', key: 'blurNotVerified' };
    case 'verify_failed':
      return { kind: 'error', key: 'blurVerifyFailed' };
    case 'failed':
      return { kind: 'error', key: 'blurFailed' };
  }
}

/**
 * Download a payment screenshot with the customer's number and
 * sender name blurred. Browser-only (uses the blob cache + canvas).
 * Returns an outcome — never throws for the expected cases, so the
 * caller can toast the right message:
 *
 * - `downloaded` — boxes found, blurred, re-read clean, file saved.
 * - `no_number_found` — locate found no number and no name: nothing
 *   downloaded; the caller should point at manual region selection.
 * - `locate_failed` — the locate call errored: nothing downloaded.
 * - `not_verified` — the blurred image still shows a readable
 *   number or sender name: nothing downloaded; manual selection is
 *   the fallback.
 * - `verify_failed` — the re-read itself errored (provider 429/5xx,
 *   timeout, network), even after one retry: nothing downloaded, and
 *   the caller must NOT claim the name is still readable — the check
 *   never ran, so the agent should try again rather than go manual.
 * - `failed` — the bytes themselves could not be fetched/encoded.
 */
export async function downloadBlurredPaymentScreenshot(
  message: Message,
  deps: {
    loadBlob?: (url: string) => Promise<Blob>;
    locate?: (messageId: string) => Promise<BlurLocateResult>;
    verify?: (
      blob: Blob,
      blurredNames?: string[],
    ) => Promise<BlurVerifyResult>;
    blur?: (blob: Blob, boxes: NormalizedBox[]) => Promise<Blob>;
    saveBlob?: (blob: Blob, filename: string) => void;
    /** Delay before the single retry of a failed verify call. */
    verifyRetryDelayMs?: number;
  } = {},
): Promise<BlurDownloadOutcome> {
  const url = message.media_url;
  if (!url) return { status: 'failed', error: 'No attachment on this message.' };
  try {
    const loadBlob =
      deps.loadBlob ??
      ((await import('./blob-cache')).loadMediaBlob as (u: string) => Promise<Blob>);
    const blob = await loadBlob(url);

    const locate = deps.locate ?? locateBoxes;
    let located: BlurLocateResult;
    try {
      located = await locate(message.id);
    } catch {
      return { status: 'locate_failed' };
    }
    if (located.noneFound || located.boxes.length === 0) {
      return { status: 'no_number_found' };
    }

    const blurredResult = await blurAndVerify(
      blob,
      located.boxes,
      deps.verify,
      located.names,
      deps.blur,
      deps.verifyRetryDelayMs,
    );
    if (!blurredResult.ok) {
      if (blurredResult.reason === 'not_verified') {
        return {
          status: 'not_verified',
          numbersFound: blurredResult.numbersFound,
          namesFound: blurredResult.namesFound,
        };
      }
      if (blurredResult.reason === 'verify_failed') {
        return {
          status: 'verify_failed',
          error: blurredResult.error,
        };
      }
      return { status: 'failed', error: blurredResult.error };
    }
    const blurred = blurredResult.blob;

    const save =
      deps.saveBlob ??
      ((b: Blob, filename: string) => downloadBlob(b, filename));
    const { mediaFilename } = await import('./filename');
    save(
      blurred,
      mediaFilename(message, 'image/jpeg').replace(
        /(\.[^.]+)?$/,
        '-blurred$1',
      ),
    );
    return {
      status: 'downloaded',
      numbersBlurred: located.numbers.length,
      namesBlurred: located.names.length,
    };
  } catch (err) {
    return {
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
