/**
 * Person-name locator for payment screenshots (AI automation batch —
 * name blur on download).
 *
 * Companion to `./number-locate`: where that module finds the phone
 * numbers to blur, this one finds the person names — the sender /
 * customer name ("From NAIMAT ULLAH" on a JazzCash receipt) — so the
 * downloaded screenshot hides who paid as well as the numbers.
 *
 * WHAT STAYS VISIBLE: the recipient. The receipt proves the payment
 * reached the business, so the recipient name is never blurred. The
 * model labels each name with a role (`sender` / `recipient` /
 * `other`); `filterNamesForBlur` keeps only sender + other names,
 * and additionally drops any name matching the account's business
 * name (`verified_name` from the WhatsApp profile — see
 * `getBusinessName` in `../marketing/chat-links`), so the brand
 * stays visible even when the model mislabels its role. The
 * business name is never hardcoded here; the caller derives it.
 *
 * HONEST LIMIT: same as number locate — Gemini returns *approximate*
 * boxes, and role labels are the model's reading of the receipt
 * layout. The blur flow never trusts the boxes alone: the blurred
 * image is re-read (`blur-verify`) and the download is refused when
 * a blurred name is still readable.
 */
import { AiError, type AiConfig } from '../ai/types';
import { aiRequestTimeoutMs } from '../ai/defaults';
import { nativeGeminiBase } from '../ai/transcribe';
import { providerHttpError, toNetworkError } from '../ai/providers/shared';
import { MAX_PAYMENT_IMAGE_BYTES } from './vision';

/** Which side of the payment a located name belongs to. */
export type PersonNameRole = 'sender' | 'recipient' | 'other';

/** One person name the model found, with its box. */
export interface LocatedName {
  /** Name exactly as shown on the receipt. */
  name: string;
  /** Normalized 0–1000 box: [x_min, y_min, x_max, y_max]. */
  box: { x_min: number; y_min: number; x_max: number; y_max: number };
  /** Model-reported confidence 0–1, or null when not given. */
  confidence: number | null;
  /** Sender = who paid, recipient = who was paid, other = anyone else. */
  role: PersonNameRole;
}

export interface LocatePersonNamesResult {
  names: LocatedName[];
  /** True when the model says it found no person name at all. */
  noneFound: boolean;
}

export interface LocatePersonNamesArgs {
  apiKey: string;
  model: string;
  /** The account's OpenAI-compatible base URL. The native Gemini base is derived from it. */
  baseUrl?: string | null;
  /** Public URL of the inbound image (the Supabase storage URL saved on the message). */
  imageUrl: string;
  mimeType?: string | null;
  /**
   * The sender name already read off this screenshot by payment
   * vision (when known). Handed to the model as a hint so it grounds
   * the *right* name instead of a nearby label.
   */
  expectedSenderName?: string | null;
  /**
   * The account's business name (WhatsApp `verified_name`). The
   * model is told NOT to list it — it must stay visible as the
   * recipient — and `filterNamesForBlur` drops it again server-side
   * in case the model lists it anyway.
   */
  businessName?: string | null;
}

const NAME_LOCATE_PROMPT = [
  'Look at this image. Find EVERY person name visible on this payment receipt — the sender name, the recipient name, and any other person name printed on it.',
  'For each name, say which side of the payment it is on: "sender" for the person who SENT the payment (labelled From / Sender), "recipient" for the person who RECEIVED it (labelled To / Recipient), "other" for any other person name.',
  'Reply with STRICT JSON only, no preamble, no markdown, no explanation:',
  '{"names": [{"name": "NAIMAT ULLAH", "box": {"x_min": 0, "y_min": 0, "x_max": 1000, "y_max": 1000}, "confidence": 0.9, "role": "sender"}], "none_found": false}',
  'Rules:',
  '- name: the name exactly as shown on the receipt.',
  '- box: the tight bounding box around the name, in 0-1000 normalized coordinates (x_min left, y_min top, x_max right, y_max bottom).',
  '- confidence: 0-1, how sure you are that this is a person name and the box covers it.',
  '- role: "sender", "recipient", or "other" as defined above.',
  '- none_found: true only when no person name is visible anywhere in the image; then names is [].',
  '- Never list amounts, phone numbers, transaction IDs, dates, or app/business names that are not a person name.',
].join(' ');

/** Clamp a coordinate to 0–1000 and round to an integer. Pure. */
export function clampNameCoord(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(1000, Math.max(0, Math.round(value)));
}

/**
 * Normalize a person name for comparison: lowercase, punctuation
 * and extra whitespace collapsed. "ALI  HASNAIN", "Ali Hasnain" and
 * "ali-hasnain" all compare equal. Pure.
 */
export function normalizePersonName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * True when `name` is the account's business name — the name that
 * must stay visible on the receipt. Compares normalized forms, so
 * casing and punctuation differences do not matter. Pure.
 */
export function isBusinessName(
  name: string | null | undefined,
  businessName: string | null | undefined,
): boolean {
  const a = normalizePersonName(name ?? '');
  const b = normalizePersonName(businessName ?? '');
  return a !== '' && a === b;
}

/**
 * True when two names refer to the same person, tolerating a partial
 * re-read: every token of the shorter name must appear as a whole
 * token of the longer one. So "NAIMAT" matches "NAIMAT ULLAH" (a
 * blurred name half-read after blurring) but "ALI" does not match
 * "SALIM". Used by blur-verify to decide whether a name it reads off
 * the blurred image is one of the names that was blurred. Pure.
 */
export function namesMatch(a: string, b: string): boolean {
  const normA = normalizePersonName(a);
  const normB = normalizePersonName(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  const tokensA = normA.split(' ');
  const tokensB = normB.split(' ');
  const [short, long] =
    tokensA.length <= tokensB.length ? [tokensA, tokensB] : [tokensB, tokensA];
  return short.every((token) => long.includes(token));
}

function parseRole(value: unknown): PersonNameRole {
  if (value === 'sender' || value === 'recipient' || value === 'other') {
    return value;
  }
  return 'other';
}

/**
 * Parse the model's name-locate reply. Tolerant of ```json fences and
 * surrounding prose (same as `parseVisionJson` / `parseLocateJson`).
 * Throws `AiError` when no JSON object can be recovered. Boxes are
 * clamped and reordered (x_min <= x_max, y_min <= y_max); entries
 * without a usable box or name are dropped rather than failing the
 * whole locate — a partial list is still useful to the blur flow.
 */
export function parseNameLocateJson(text: string): LocatePersonNamesResult {
  const unfenced = text
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new AiError('Gemini returned no JSON for the name locate.', {
      code: 'name_locate_bad_json',
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(unfenced.slice(start, end + 1));
  } catch {
    throw new AiError(
      'Gemini returned unparseable JSON for the name locate.',
      { code: 'name_locate_bad_json' },
    );
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AiError(
      'Gemini returned no JSON object for the name locate.',
      { code: 'name_locate_bad_json' },
    );
  }
  const obj = raw as Record<string, unknown>;
  const names: LocatedName[] = [];
  if (Array.isArray(obj.names)) {
    for (const entry of obj.names as unknown[]) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const name =
        typeof rec.name === 'string' ? rec.name.trim() : '';
      const box = rec.box as Record<string, unknown> | null;
      if (!name || !box || typeof box !== 'object') continue;
      const xMin = clampNameCoord(box.x_min);
      const yMin = clampNameCoord(box.y_min);
      const xMax = clampNameCoord(box.x_max);
      const yMax = clampNameCoord(box.y_max);
      if (xMax <= xMin || yMax <= yMin) continue;
      const confidence =
        typeof rec.confidence === 'number' &&
        Number.isFinite(rec.confidence)
          ? Math.min(1, Math.max(0, rec.confidence))
          : null;
      names.push({
        name,
        box: { x_min: xMin, y_min: yMin, x_max: xMax, y_max: yMax },
        confidence,
        role: parseRole(rec.role),
      });
    }
  }
  return {
    names,
    noneFound: obj.none_found === true || names.length === 0,
  };
}

/**
 * Which located names get blurred: every name EXCEPT the recipient
 * (the payment reaching the business is the proof) and any name
 * matching the account's business name (kept visible even when the
 * model mislabels its role). Pure.
 */
export function filterNamesForBlur(
  names: LocatedName[],
  businessName: string | null | undefined,
): LocatedName[] {
  return names.filter(
    (n) =>
      n.role !== 'recipient' && !isBusinessName(n.name, businessName),
  );
}

/**
 * Locate person names on an image with Gemini vision. Downloads the
 * image (capped at 20 MB, same as payment vision), sends it inline to
 * the native `generateContent` endpoint, and returns the names with
 * boxes and roles. Throws `AiError` on any failure; the caller
 * treats that as "name locate failed" and falls back to the verify
 * re-read as the backstop (see the blur-locate route).
 */
export async function locatePersonNames(
  args: LocatePersonNamesArgs,
): Promise<LocatePersonNamesResult> {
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

  let prompt = NAME_LOCATE_PROMPT;
  if (args.expectedSenderName) {
    prompt += ` Hint: a payment-vision pass already read the sender name as ${args.expectedSenderName.trim()} — ground that name first when it is visible, then list any other person name.`;
  }
  if (args.businessName?.trim()) {
    prompt += ` The business/recipient name is ${args.businessName.trim()} — do NOT list it; it must stay visible on the receipt.`;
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

  if (!res.ok) throw await providerHttpError('Gemini name locate', res);

  const data = (await res.json().catch(() => null)) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[];
  } | null;
  const text = (data?.candidates?.[0]?.content?.parts ?? [])
    .map((p) => p.text || '')
    .join('')
    .trim();
  if (!text) {
    throw new AiError('Gemini returned an empty name locate result.', {
      code: 'empty_name_locate',
    });
  }
  return parseNameLocateJson(text);
}

/** Whether this account can run Gemini vision (same rule as payment vision). */
export function canUseNameLocate(config: AiConfig | null): boolean {
  return (
    config !== null &&
    config.provider === 'openai_compatible' &&
    (config.baseUrl ?? '').includes('generativelanguage.googleapis.com')
  );
}
