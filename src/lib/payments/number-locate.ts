/**
 * Phone-number locator for payment screenshots (AI automation batch,
 * Feature 1 — privacy blur).
 *
 * Reuses the Phase 2 payment-vision path (native Gemini
 * `generateContent`, same as `../ai/transcribe.ts` and
 * `./vision.ts`): the image bytes go inline to the native endpoint,
 * and the model returns the bounding box of every phone number it
 * can see, in normalized 0–1000 coordinates.
 *
 * HONEST LIMIT: Gemini returns *approximate* boxes — it is a
 * vision-language model, not an OCR engine with pixel-exact
 * coordinates. A box can miss the digits, clip them, or catch a
 * nearby number (an amount, a transaction id). That is why the blur
 * flow never trusts the boxes alone: the blurred image is re-read
 * (see `blur-verify`) and the UI offers manual region selection
 * whenever the locate confidence is low or verification fails.
 * Boxes are padded before blurring to absorb small grounding errors.
 */
import { AiError, type AiConfig } from '../ai/types';
import { aiRequestTimeoutMs } from '../ai/defaults';
import { nativeGeminiBase } from '../ai/transcribe';
import { providerHttpError, toNetworkError } from '../ai/providers/shared';
import { MAX_PAYMENT_IMAGE_BYTES } from './vision';

/** One phone number the model found, with its box. */
export interface LocatedNumber {
  /** Digits as read off the image (spaces/dashes kept out). */
  digits: string;
  /** Normalized 0–1000 box: [x_min, y_min, x_max, y_max]. */
  box: { x_min: number; y_min: number; x_max: number; y_max: number };
  /** Model-reported confidence 0–1, or null when not given. */
  confidence: number | null;
}

export interface LocatePhoneNumbersResult {
  numbers: LocatedNumber[];
  /** True when the model says it found no phone number at all. */
  noneFound: boolean;
}

export interface LocatePhoneNumbersArgs {
  apiKey: string;
  model: string;
  /** The account's OpenAI-compatible base URL. The native Gemini base is derived from it. */
  baseUrl?: string | null;
  /** Public URL of the inbound image (the Supabase storage URL saved on the message). */
  imageUrl: string;
  mimeType?: string | null;
  /**
   * The sender number already read off this screenshot by payment
   * vision (when known). Handed to the model as a hint so it grounds
   * the *right* digit string instead of an amount or transaction id.
   */
  expectedNumber?: string | null;
}

const LOCATE_PROMPT = [
  'Look at this image. Find EVERY phone number visible in it — mobile numbers with or without a country code, with spaces or dashes between digits (for example 03XX-XXXXXXX, +92 3XX XXXXXXX).',
  'Ignore amounts, transaction IDs, dates, and other digit strings that are not phone numbers.',
  'Reply with STRICT JSON only, no preamble, no markdown, no explanation:',
  '{"numbers": [{"digits": "03123456789", "box": {"x_min": 0, "y_min": 0, "x_max": 1000, "y_max": 1000}, "confidence": 0.9}], "none_found": false}',
  'Rules:',
  '- digits: the number with all spaces and dashes removed, keeping a leading + when shown.',
  '- box: the tight bounding box around the digits, in 0-1000 normalized coordinates (x_min left, y_min top, x_max right, y_max bottom).',
  '- confidence: 0-1, how sure you are that this is a phone number and the box covers it.',
  '- none_found: true only when no phone number is visible anywhere in the image; then numbers is [].',
  '- When several numbers are visible, list all of them.',
].join(' ');

/**
 * Keep only the digits (and a leading +) of a phone number, so
 * "03XX-XXXXXXX" and "03XX XXXXXXX" compare equal. Pure.
 */
export function normalizeNumberDigits(value: string): string {
  const trimmed = value.trim();
  const plus = trimmed.startsWith('+') ? '+' : '';
  return plus + trimmed.replace(/[^\d]/g, '');
}

/** Clamp a coordinate to 0–1000 and round to an integer. Pure. */
export function clampCoord(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(1000, Math.max(0, Math.round(value)));
}

/**
 * Parse the model's locate reply. Tolerant of ```json fences and
 * surrounding prose (same as `parseVisionJson`). Throws `AiError`
 * when no JSON object can be recovered. Boxes are clamped and
 * reordered (x_min <= x_max, y_min <= y_max); entries without a
 * usable box or digits are dropped rather than failing the whole
 * locate — a partial list is still useful to the blur flow.
 */
export function parseLocateJson(text: string): LocatePhoneNumbersResult {
  const unfenced = text
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new AiError('Gemini returned no JSON for the number locate.', {
      code: 'locate_bad_json',
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(unfenced.slice(start, end + 1));
  } catch {
    throw new AiError(
      'Gemini returned unparseable JSON for the number locate.',
      { code: 'locate_bad_json' },
    );
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AiError(
      'Gemini returned no JSON object for the number locate.',
      { code: 'locate_bad_json' },
    );
  }
  const obj = raw as Record<string, unknown>;
  const numbers: LocatedNumber[] = [];
  if (Array.isArray(obj.numbers)) {
    for (const entry of obj.numbers as unknown[]) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const digits =
        typeof rec.digits === 'string' ? normalizeNumberDigits(rec.digits) : '';
      const box = rec.box as Record<string, unknown> | null;
      if (!digits || !box || typeof box !== 'object') continue;
      const xMin = clampCoord(box.x_min);
      const yMin = clampCoord(box.y_min);
      const xMax = clampCoord(box.x_max);
      const yMax = clampCoord(box.y_max);
      if (xMax <= xMin || yMax <= yMin) continue;
      const confidence =
        typeof rec.confidence === 'number' &&
        Number.isFinite(rec.confidence)
          ? Math.min(1, Math.max(0, rec.confidence))
          : null;
      numbers.push({
        digits,
        box: { x_min: xMin, y_min: yMin, x_max: xMax, y_max: yMax },
        confidence,
      });
    }
  }
  return {
    numbers,
    noneFound: obj.none_found === true || numbers.length === 0,
  };
}

/**
 * Locate phone numbers on an image with Gemini vision. Downloads the
 * image (capped at 20 MB, same as payment vision), sends it inline to
 * the native `generateContent` endpoint, and returns the boxes.
 * Throws `AiError` on any failure; the caller treats that as
 * "locate failed" and falls back to manual region selection.
 */
export async function locatePhoneNumbers(
  args: LocatePhoneNumbersArgs,
): Promise<LocatePhoneNumbersResult> {
  const { apiKey, model, baseUrl, imageUrl } = args;
  const mimeType = args.mimeType || 'image/jpeg';
  const timeoutMs = aiRequestTimeoutMs();

  let imageRes: Response;
  try {
    imageRes = await fetch(imageUrl, {
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw toNetworkError(err);
  }
  if (!imageRes.ok) {
    throw new AiError(
      `Could not download the payment screenshot (HTTP ${imageRes.status}).`,
      { code: 'image_download_failed', status: 502 },
    );
  }
  const bytes = Buffer.from(await imageRes.arrayBuffer());
  if (bytes.length === 0) {
    throw new AiError('The payment screenshot was empty.', {
      code: 'image_empty',
      status: 502,
    });
  }
  if (bytes.length > MAX_PAYMENT_IMAGE_BYTES) {
    throw new AiError('The payment screenshot is too large to analyse.', {
      code: 'image_too_large',
      status: 413,
    });
  }

  const prompt = args.expectedNumber
    ? `${LOCATE_PROMPT} Hint: a payment-vision pass already read the sender number as ${normalizeNumberDigits(args.expectedNumber)} — ground that number first when it is visible, then list any other phone numbers.`
    : LOCATE_PROMPT;
  const endpoint = `${nativeGeminiBase(baseUrl)}models/${encodeURIComponent(model)}:generateContent`;
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { inlineData: { mimeType, data: bytes.toString('base64') } },
              { text: prompt },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw toNetworkError(err);
  }

  if (!res.ok) throw await providerHttpError('Gemini number locate', res);

  const data = (await res.json().catch(() => null)) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[];
  } | null;
  const text = (data?.candidates?.[0]?.content?.parts ?? [])
    .map((p) => p.text || '')
    .join('')
    .trim();
  if (!text) {
    throw new AiError('Gemini returned an empty locate result.', {
      code: 'empty_locate',
    });
  }
  return parseLocateJson(text);
}

/** Whether this account can run Gemini vision (same rule as payment vision). */
export function canUseNumberLocate(config: AiConfig | null): boolean {
  return (
    config !== null &&
    config.provider === 'openai_compatible' &&
    (config.baseUrl ?? '').includes('generativelanguage.googleapis.com')
  );
}
