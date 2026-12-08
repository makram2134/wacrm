/**
 * Payment-screenshot vision (Phase 2, feature 1).
 *
 * Reads the amount, sender number and sender name off an inbound
 * payment screenshot with Gemini's native `generateContent` API —
 * the same direct-REST pattern as voice-note transcription
 * (`../ai/transcribe.ts`): the OpenAI-compatible endpoint has no
 * image input, so the image bytes go inline to the native endpoint.
 *
 * HONEST LIMIT: this extracts what the model *reads* off the image.
 * It is heuristics, not forensic verification — a screenshot can be
 * edited, so vision output NEVER auto-confirms a payment; it only
 * flags the order for the agent (see `./webhook.ts`).
 */
import { AiError, type AiConfig } from '../ai/types';
import { aiRequestTimeoutMs } from '../ai/defaults';
import { nativeGeminiBase } from '../ai/transcribe';
import { providerHttpError, toNetworkError } from '../ai/providers/shared';

/** Gemini `generateContent` accepts inline images up to 20 MB. */
export const MAX_PAYMENT_IMAGE_BYTES = 20 * 1024 * 1024;

export interface PaymentVisionResult {
  /** Amount in PKR as read off the screenshot, or null when unreadable. */
  amount_rs: number | null;
  /** Sender's phone number as shown on the receipt, or null. */
  sender_number: string | null;
  /** Sender's name as shown on the receipt, or null. */
  sender_name: string | null;
  /** Whether the image looks like a payment transaction screenshot. */
  is_payment_screenshot: boolean;
}

export interface AnalyzePaymentScreenshotArgs {
  apiKey: string;
  model: string;
  /** The account's OpenAI-compatible base URL. The native Gemini base is derived from it. */
  baseUrl?: string | null;
  /** Public URL of the inbound image (the Supabase storage URL saved on the message). */
  imageUrl: string;
  mimeType?: string | null;
}

/**
 * Whether this account can run payment vision. Same rule as voice-note
 * transcription (`../ai/draft-context.ts` `canTranscribeVoiceNotes`):
 * only Gemini accounts (the native Gemini API); other providers keep
 * the old behaviour — the image is recorded without vision.
 */
export function canUseGeminiVision(config: AiConfig | null): boolean {
  return (
    config !== null &&
    config.provider === 'openai_compatible' &&
    (config.baseUrl ?? '').includes('generativelanguage.googleapis.com')
  );
}

const VISION_PROMPT = [
  'Look at this image. Is it a payment transaction screenshot or receipt',
  '(JazzCash, Easypaisa, a bank app, or another mobile wallet)?',
  'Reply with STRICT JSON only, no preamble, no markdown, no explanation:',
  '{"amount_rs": number|null, "sender_number": string|null, "sender_name": string|null, "is_payment_screenshot": boolean}',
  'Rules:',
  '- amount_rs: the amount paid, in PKR (Rs), as a plain number. Null when the image is not a payment screenshot or no amount is readable.',
  '- sender_number: the phone number of the person who SENT the payment, digits only (keep the country code when shown). Null when not shown.',
  '- sender_name: the sender name exactly as shown on the receipt. Null when not shown.',
  '- is_payment_screenshot: true only when the image is a payment transaction screenshot or receipt; false for photos, chats, memes, documents, or anything else.',
].join(' ');

/**
 * Parse the model's reply into a `PaymentVisionResult`. Tolerant of
 * the usual model wrapping: ```json fences and surrounding prose.
 * Throws `AiError` when no JSON object can be recovered.
 */
export function parseVisionJson(text: string): PaymentVisionResult {
  const unfenced = text
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new AiError('Gemini returned no JSON for the payment screenshot.', {
      code: 'vision_bad_json',
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(unfenced.slice(start, end + 1));
  } catch {
    throw new AiError(
      'Gemini returned unparseable JSON for the payment screenshot.',
      {
        code: 'vision_bad_json',
      }
    );
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AiError(
      'Gemini returned no JSON object for the payment screenshot.',
      {
        code: 'vision_bad_json',
      }
    );
  }
  const obj = raw as Record<string, unknown>;
  const amount = obj.amount_rs;
  const amount_rs =
    typeof amount === 'number' && Number.isFinite(amount)
      ? amount
      : typeof amount === 'string' &&
          amount.trim() !== '' &&
          Number.isFinite(Number(amount))
        ? Number(amount)
        : null;
  const sender_number =
    typeof obj.sender_number === 'string' && obj.sender_number.trim() !== ''
      ? obj.sender_number.trim()
      : null;
  const sender_name =
    typeof obj.sender_name === 'string' && obj.sender_name.trim() !== ''
      ? obj.sender_name.trim()
      : null;
  return {
    amount_rs,
    sender_number,
    sender_name,
    is_payment_screenshot: obj.is_payment_screenshot === true,
  };
}

export interface AnalyzePaymentScreenshotBytesArgs {
  apiKey: string;
  model: string;
  /** The account's OpenAI-compatible base URL. The native Gemini base is derived from it. */
  baseUrl?: string | null;
  /** Raw image bytes (already downloaded / produced in-process). */
  bytes: Buffer;
  mimeType?: string | null;
}

/**
 * Analyse payment-screenshot bytes with Gemini vision. Same
 * `generateContent` call as `analyzePaymentScreenshot`, but the
 * caller supplies the bytes — used by the blur-verify route, which
 * re-reads a blurred image produced in the browser and must not
 * round-trip it through a URL first.
 */
export async function analyzePaymentScreenshotFromBytes(
  args: AnalyzePaymentScreenshotBytesArgs,
): Promise<PaymentVisionResult> {
  const { apiKey, model, baseUrl } = args;
  const mimeType = args.mimeType || 'image/jpeg';
  const timeoutMs = aiRequestTimeoutMs();
  const bytes = args.bytes;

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
              { text: VISION_PROMPT },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw toNetworkError(err);
  }

  if (!res.ok) throw await providerHttpError('Gemini payment vision', res);

  const data = (await res.json().catch(() => null)) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[];
  } | null;
  const text = (data?.candidates?.[0]?.content?.parts ?? [])
    .map((p) => p.text || '')
    .join('')
    .trim();
  if (!text) {
    throw new AiError('Gemini returned an empty vision result.', {
      code: 'empty_vision',
    });
  }
  return parseVisionJson(text);
}

/**
 * Analyse an inbound payment screenshot with Gemini vision.
 * Downloads the image (capped at 20 MB), sends it inline to the
 * native `generateContent` endpoint, and returns the extracted
 * fields. Throws `AiError` on any failure; the caller treats that
 * as "vision failed" and records the proof without vision data.
 */
export async function analyzePaymentScreenshot(
  args: AnalyzePaymentScreenshotArgs
): Promise<PaymentVisionResult> {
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
      { code: 'image_download_failed', status: 502 }
    );
  }
  const bytes = Buffer.from(await imageRes.arrayBuffer());
  return analyzePaymentScreenshotFromBytes({
    apiKey,
    model,
    baseUrl,
    bytes,
    mimeType,
  });
}
