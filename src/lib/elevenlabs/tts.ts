/**
 * ElevenLabs TTS service — voice-note synthesis on top of
 * `client.ts`, returning the EXACT same shape as the Gemini path
 * (`TtsSynthesisResult` from `@/lib/experience/tts`) so callers can
 * swap providers without changing send logic.
 *
 * Pipeline (sync): validate -> POST /v1/tts -> fetch `direct_url`
 * (MP3) -> decode to PCM (`mp3-decode.ts`) -> Ogg/Opus with the
 * EXISTING `pcm16ToOggOpus` -> upload to the `chat-media` bucket.
 * The audio is NEVER sent as an MP3: a voice note must be
 * Ogg/Opus (`voice: true`), and an MP3 would land as an audio file.
 *
 * Voice quality (2026-12-09 fix): a stored engine of `el` is
 * upgraded to `elpro` when the account's `/v1/me` reports `elpro`
 * unlocked, and the `advanced` block (stability 0.5, similarity
 * 0.75, style 0.5 — starting defaults from general practice, not
 * spec-recommended values) is sent ONLY on engines the provider
 * spec lists for it (`elpro` / `hailuo` / `cartesia`), never on
 * `el`. See `resolveEffectiveElevenLabsEngine` and
 * `advancedOptionsForEngine`.
 *
 * Nothing here fabricates audio: every failure returns
 * `{ ok: false, code, message }` — never a silent file, placeholder
 * clip, or fake voice note.
 */
import { createHash } from 'node:crypto';
import {
  TTS_EMPTY_AUDIO_CODE,
  TTS_ENCODE_FAILED_CODE,
  TTS_PROVIDER_ERROR_CODE,
  TTS_PROVIDER_TIMEOUT_CODE,
  TTS_UPLOAD_FAILED_CODE,
  type TtsStorage,
  type TtsSynthesisResult,
} from '@/lib/experience/tts';
import { pcm16ToOggOpus } from '@/lib/experience/opus-ogg';
import { buildMediaPath } from '@/lib/storage/upload-media';
import {
  ElevenLabsError,
  createElevenLabsClient,
  isEngineUnlocked,
  type ElevenLabsAdvancedOptions,
  type ElevenLabsClient,
  type ElevenLabsConfig,
  type ElevenLabsMe,
} from './client';
import { decodeMp3ToPcm16, type DecodedMp3 } from './mp3-decode';

export const ELEVENLABS_NOT_CONFIGURED_CODE = 'elevenlabs_not_configured';
export const ELEVENLABS_CREDITS_EXHAUSTED_CODE = 'elevenlabs_credits_exhausted';
export const ELEVENLABS_VOICE_NOT_FOUND_CODE = 'elevenlabs_voice_not_found';
export const ELEVENLABS_LATIN_ONLY_CODE = 'elevenlabs_latin_only';
export const ELEVENLABS_CHAR_LIMIT_CODE = 'elevenlabs_char_limit';
export const ELEVENLABS_INVALID_INPUT_CODE = 'elevenlabs_invalid_input';

/**
 * When `/v1/me` is unreachable (or reports no limit), the char
 * limit falls back to this safe local cap instead of failing the
 * reply. Same value as the Gemini `TTS_MAX_CHARS` voice-note cap.
 */
export const ELEVENLABS_FALLBACK_CHAR_LIMIT = 1000;

/** Timeout for fetching the MP3 at `direct_url`. */
export const ELEVENLABS_AUDIO_FETCH_TIMEOUT_MS = 30_000;

/**
 * Engines the pinned provider spec lists for the `advanced`
 * tuning block ("1 to pass stability / similarity / style / model
 * (Eleven Pro, Hailuo, Cartesia)"). Engine `el` is NOT in that
 * list, so `advanced` is NEVER sent on `el` — the provider offers
 * no expressiveness controls there. The gate lives here, in the
 * service layer, so no caller can accidentally send `advanced`
 * on `el` (see `advancedOptionsForEngine`).
 */
export const ELEVENLABS_ADVANCED_ENGINES: readonly string[] = [
  'elpro',
  'hailuo',
  'cartesia',
];

/**
 * Starting `advanced` values sent on engines that support them
 * (see `ELEVENLABS_ADVANCED_ENGINES`). Balanced starting defaults
 * from general ElevenLabs practice — NOT values recommended by
 * the pinned provider spec, which documents no recommended values
 * for stability / similarity / style. `model` is left unset (the
 * spec says only "Eleven Pro only", with no value list).
 * Tuning guidance (voice-quality diagnosis 2026-12-09): if
 * delivery is still flat, raise `style` toward 0.7 and lower
 * `stability` toward 0.35; if it becomes unstable or slurred,
 * raise `stability` toward 0.65 and lower `style` toward 0.3 —
 * one parameter at a time, re-listening after each change.
 */
export const ELEVENLABS_DEFAULT_ADVANCED: {
  stability: number;
  similarity: number;
  style: number;
} = { stability: 0.5, similarity: 0.75, style: 0.5 };

/**
 * Effective engine for a synthesis: a stored `el` is upgraded to
 * `elpro` when the account's `/v1/me` reports `elpro` unlocked
 * (the Pro tier is what unlocks the `advanced` block, and the
 * registry rows for Anika/Viraj were saved as `el`). Any other
 * stored engine is used as-is, and when `/v1/me` is unreachable
 * (`me` null) or `elpro` is not unlocked, the stored engine is
 * used unchanged — the upgrade never invents an engine the
 * account cannot use. Pure — no DB, no network; the caller
 * supplies the already-fetched (60 s-cached) `/v1/me` result.
 */
export function resolveEffectiveElevenLabsEngine(
  storedEngine: string,
  me: ElevenLabsMe | null
): string {
  if (
    storedEngine.trim().toLowerCase() === 'el' &&
    me &&
    isEngineUnlocked(me.engines, 'elpro')
  ) {
    return 'elpro';
  }
  return storedEngine;
}

/**
 * The `advanced` block to send for an effective engine, or
 * `undefined` when the engine does not support it. An explicit
 * caller override merges over the starting defaults (so a caller
 * may tune one value, e.g. `style`, without restating the rest);
 * on `el` the override is dropped entirely — the spec gate wins
 * over any caller-supplied values.
 */
export function advancedOptionsForEngine(
  effectiveEngine: string,
  override?: ElevenLabsAdvancedOptions
): ElevenLabsAdvancedOptions | undefined {
  if (
    !ELEVENLABS_ADVANCED_ENGINES.includes(
      effectiveEngine.trim().toLowerCase()
    )
  ) {
    return undefined;
  }
  return { ...ELEVENLABS_DEFAULT_ADVANCED, ...(override ?? {}) };
}

/**
 * Non-Latin scripts (Arabic, Cyrillic, CJK, Devanagari, …). Cartesia
 * is Latin-only, so any letter in one of these scripts rejects the
 * request BEFORE it is submitted. Accented Latin (é, ü, ñ) passes.
 */
const NON_LATIN_SCRIPT_RE =
  /[\p{Script=Arabic}\p{Script=Armenian}\p{Script=Bengali}\p{Script=Cyrillic}\p{Script=Devanagari}\p{Script=Ethiopic}\p{Script=Georgian}\p{Script=Greek}\p{Script=Gujarati}\p{Script=Gurmukhi}\p{Script=Han}\p{Script=Hangul}\p{Script=Hebrew}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Kannada}\p{Script=Khmer}\p{Script=Lao}\p{Script=Malayalam}\p{Script=Mongolian}\p{Script=Myanmar}\p{Script=Oriya}\p{Script=Syriac}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Thai}\p{Script=Tibetan}]/u;

export function containsNonLatinScript(text: string): boolean {
  return NON_LATIN_SCRIPT_RE.test(text);
}

export interface ElevenLabsTtsDeps {
  config: ElevenLabsConfig;
  text: string;
  voiceId: string;
  engine: string;
  storage: TtsStorage;
  accountId: string;
  fetchImpl?: typeof fetch;
  speed?: number;
  /**
   * Optional `advanced` override, merged over
   * `ELEVENLABS_DEFAULT_ADVANCED` (see
   * `advancedOptionsForEngine`). Only sent when the EFFECTIVE
   * engine supports it (`elpro` / `hailuo` / `cartesia`) — on
   * `el` it is dropped, never sent.
   */
  advanced?: ElevenLabsAdvancedOptions;
  /** Injectable MP3 decoder (tests pass a stub; default is real). */
  decodeMp3?: (mp3: Buffer) => Promise<DecodedMp3>;
  /** Injectable client (tests / Worker C reuse; default is built). */
  client?: ElevenLabsClient;
}

export interface ElevenLabsTtsAsyncDeps {
  config: ElevenLabsConfig;
  text: string;
  voiceId: string;
  engine: string;
  accountId: string;
  fetchImpl?: typeof fetch;
  speed?: number;
  /** Same `advanced` override as `ElevenLabsTtsDeps` (gated the same way). */
  advanced?: ElevenLabsAdvancedOptions;
  client?: ElevenLabsClient;
}

export type ElevenLabsAsyncResult =
  { ok: true; taskId: string } | { ok: false; code: string; message: string };

export type ElevenLabsWaitResult =
  | {
      status: 'completed';
      audioUrl?: string;
      creditsLeft?: unknown;
    }
  | { status: 'failed'; error?: string }
  | { status: 'unknown' };

export interface ElevenLabsWaitOptions {
  /** Default 60 000 ms. On expiry the job may still be processing. */
  deadlineMs?: number;
  /** Default 2 500 ms. */
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

type Failure = { ok: false; code: string; message: string };

function failure(code: string, message: string): Failure {
  return { ok: false, code, message };
}

/**
 * Map a client error onto the TTS result codes. Provider-side
 * failures keep the existing `TTS_*` codes where they fit; only
 * ElevenLabs-specific states get new codes.
 */
function mapClientError(err: unknown): Failure {
  if (err instanceof ElevenLabsError) {
    switch (err.code) {
      case 'elevenlabs_credits_exhausted':
        return failure(
          ELEVENLABS_CREDITS_EXHAUSTED_CODE,
          'Not enough ElevenLabs credits for this voice note — top up or wait for the plan to reset.'
        );
      case 'elevenlabs_not_found':
        return failure(
          ELEVENLABS_VOICE_NOT_FOUND_CODE,
          'The ElevenLabs voice was not found — refresh the voice list and pick a voice again.'
        );
      case 'elevenlabs_timeout':
        return failure(
          TTS_PROVIDER_TIMEOUT_CODE,
          'ElevenLabs TTS timed out while generating the voice note — try again.'
        );
      case 'elevenlabs_unauthorized':
        return failure(
          TTS_PROVIDER_ERROR_CODE,
          'ElevenLabs rejected the saved API key — check the key in settings.'
        );
      case 'elevenlabs_edge_unreachable':
        return failure(
          TTS_PROVIDER_ERROR_CODE,
          'ElevenLabs API is temporarily unreachable from this server — try again shortly.'
        );
      default:
        return failure(
          TTS_PROVIDER_ERROR_CODE,
          `ElevenLabs TTS failed (HTTP ${err.status || 'unknown'}): ${err.message}`
        );
    }
  }
  return failure(
    TTS_PROVIDER_ERROR_CODE,
    'ElevenLabs TTS could not be reached — check the connection and try again.'
  );
}

/**
 * Shared pre-flight validation for sync and async synthesis.
 * Returns the trimmed text, or a failure. The char limit comes
 * from `/v1/me` (cached 60 s by the client); when the account
 * limit is unknown, the safe local cap applies instead of failing.
 */
async function validateTtsInput(deps: {
  config: ElevenLabsConfig;
  text: string;
  voiceId: string;
  engine: string;
  fetchImpl?: typeof fetch;
  client?: ElevenLabsClient;
}): Promise<
  | {
      ok: true;
      text: string;
      client: ElevenLabsClient;
      /**
       * Engine actually used for this synthesis: the stored
       * engine, except a stored `el` becomes `elpro` when the
       * account's `/v1/me` reports `elpro` unlocked (see
       * `resolveEffectiveElevenLabsEngine`). Callers must use
       * this value — never `deps.engine` — for the synthesis
       * call and the dedup key, so the `advanced` gate in
       * `advancedOptionsForEngine` follows the effective engine.
       */
      effectiveEngine: string;
    }
  | { ok: false; code: string; message: string }
> {
  if (!deps.config?.apiKey || !deps.config.apiKey.trim()) {
    return failure(
      ELEVENLABS_NOT_CONFIGURED_CODE,
      'ElevenLabs is not configured — no API key is saved for this account, so this reply cannot be sent as a voice note.'
    );
  }
  const text = typeof deps.text === 'string' ? deps.text.trim() : '';
  if (!text) {
    return failure(ELEVENLABS_INVALID_INPUT_CODE, 'text is required');
  }
  if (!deps.voiceId || !deps.voiceId.trim()) {
    return failure(ELEVENLABS_INVALID_INPUT_CODE, 'voiceId is required');
  }
  if (!deps.engine || !deps.engine.trim()) {
    return failure(ELEVENLABS_INVALID_INPUT_CODE, 'engine is required');
  }
  if (
    deps.engine.trim().toLowerCase() === 'cartesia' &&
    containsNonLatinScript(text)
  ) {
    return failure(
      ELEVENLABS_LATIN_ONLY_CODE,
      'Cartesia only supports Latin-script text — this message contains non-Latin characters, so it cannot be spoken with the Cartesia engine. Pick another engine.'
    );
  }
  const client =
    deps.client ??
    createElevenLabsClient(deps.config, { fetchImpl: deps.fetchImpl });
  let limit = ELEVENLABS_FALLBACK_CHAR_LIMIT;
  let limitKnown = false;
  // The SAME /v1/me call serves the char limit AND the engine
  // upgrade: when it reports `elpro` unlocked, a stored `el`
  // synthesises as `elpro`. When it is unreachable (`me` stays
  // null) the stored engine is used unchanged.
  let me: ElevenLabsMe | null = null;
  try {
    me = await client.getMe();
    if (
      typeof me.charsPerGeneration === 'number' &&
      me.charsPerGeneration > 0
    ) {
      limit = me.charsPerGeneration;
      limitKnown = true;
    }
  } catch {
    // /v1/me unreachable: keep the safe local cap and continue —
    // the synthesis call itself will surface a real key/plan error.
  }
  if (text.length > limit) {
    return failure(
      ELEVENLABS_CHAR_LIMIT_CODE,
      `text is too long for one ElevenLabs generation (max ${limit} characters${
        limitKnown ? '' : ' — account limit unknown, using a safe cap'
      })`
    );
  }
  return {
    ok: true,
    text,
    client,
    effectiveEngine: resolveEffectiveElevenLabsEngine(deps.engine, me),
  };
}

/**
 * In-flight dedup: identical submissions (same account + text +
 * voice + EFFECTIVE engine + speed + advanced values) share one
 * upstream call. Same key returns the SAME promise — never a
 * second POST, never a second charge. Entries are removed as soon
 * as they settle.
 */
const inFlightSync = new Map<string, Promise<TtsSynthesisResult>>();
const inFlightAsync = new Map<string, Promise<ElevenLabsAsyncResult>>();

function dedupKey(parts: (string | number | undefined)[]): string {
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

/** Test-only: drop in-flight entries between tests. */
export function clearElevenLabsTtsInFlight(): void {
  inFlightSync.clear();
  inFlightAsync.clear();
}

export interface ElevenLabsMp3ConvertDeps {
  /** Provider MP3 URL (the `direct_url` / poll `audioUrl`). */
  mp3Url: string;
  storage: TtsStorage;
  accountId: string;
  fetchImpl?: typeof fetch;
  /** Injectable MP3 decoder (tests pass a stub; default is real). */
  decodeMp3?: (mp3: Buffer) => Promise<DecodedMp3>;
}

/**
 * Convert a provider MP3 URL into a chat-media Ogg/Opus voice
 * note: fetch the MP3 -> decode to PCM (`mp3-decode.ts`) -> Ogg/Opus
 * with the EXISTING `pcm16ToOggOpus` -> upload to the `chat-media`
 * bucket. Returns the chat-media public URL on success; on any
 * failure a specific `{ ok: false, code, message }` — never an MP3
 * URL, never a silent file. Shared by the sync path and by the
 * async poll (`[taskId]` route), so a completed async job ends up
 * as a real voice note, not an audio file.
 */
export async function convertElevenLabsMp3ToVoiceNote(
  deps: ElevenLabsMp3ConvertDeps
): Promise<TtsSynthesisResult> {
  if (!deps.storage) {
    return failure(
      TTS_UPLOAD_FAILED_CODE,
      'Voice-note storage is unavailable, so the audio cannot be sent.'
    );
  }
  if (!deps.mp3Url) {
    return failure(
      TTS_EMPTY_AUDIO_CODE,
      'ElevenLabs returned no audio for this text.'
    );
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  let mp3: Buffer;
  try {
    const res = await fetchImpl(deps.mp3Url, {
      signal: AbortSignal.timeout(ELEVENLABS_AUDIO_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      return failure(
        TTS_PROVIDER_ERROR_CODE,
        `ElevenLabs audio could not be downloaded (HTTP ${res.status}).`
      );
    }
    mp3 = Buffer.from(await res.arrayBuffer());
  } catch (err) {
    const isTimeout =
      (err as { name?: unknown })?.name === 'TimeoutError' ||
      (err as { name?: unknown })?.name === 'AbortError';
    return failure(
      isTimeout ? TTS_PROVIDER_TIMEOUT_CODE : TTS_PROVIDER_ERROR_CODE,
      isTimeout
        ? 'ElevenLabs audio download timed out — try again.'
        : 'ElevenLabs audio could not be downloaded — check the connection and try again.'
    );
  }
  if (mp3.length === 0) {
    return failure(
      TTS_EMPTY_AUDIO_CODE,
      'ElevenLabs returned no audio for this text.'
    );
  }

  let decoded: DecodedMp3;
  try {
    const decode = deps.decodeMp3 ?? decodeMp3ToPcm16;
    decoded = await decode(mp3);
  } catch {
    return failure(
      TTS_ENCODE_FAILED_CODE,
      'The ElevenLabs audio could not be decoded as a voice note.'
    );
  }
  if (!decoded.pcm || decoded.pcm.length === 0) {
    return failure(
      TTS_EMPTY_AUDIO_CODE,
      'ElevenLabs returned no audio for this text.'
    );
  }

  let ogg: Buffer;
  try {
    ogg = pcm16ToOggOpus(decoded.pcm, decoded.sampleRate);
  } catch {
    return failure(
      TTS_ENCODE_FAILED_CODE,
      'The synthesised audio could not be encoded as a voice note.'
    );
  }

  const storagePath = buildMediaPath(
    deps.accountId,
    'tts-voice.ogg',
    Date.now()
  );
  const { error } = await deps.storage.uploadOgg(storagePath, ogg);
  if (error) {
    return failure(
      TTS_UPLOAD_FAILED_CODE,
      `The voice note could not be uploaded (${error.message}).`
    );
  }
  return {
    ok: true,
    audioUrl: deps.storage.publicUrl(storagePath),
    storagePath,
  };
}

async function runSyncSynthesis(
  deps: ElevenLabsTtsDeps,
  text: string,
  client: ElevenLabsClient,
  effectiveEngine: string,
  advanced: ElevenLabsAdvancedOptions | undefined
): Promise<TtsSynthesisResult> {
  let directUrl: string | undefined;
  try {
    const result = await client.synthesize({
      input: text,
      voiceId: deps.voiceId,
      engine: effectiveEngine,
      speed: deps.speed,
      advanced,
    });
    directUrl = result.directUrl;
  } catch (err) {
    return mapClientError(err);
  }
  if (!directUrl) {
    return failure(
      TTS_EMPTY_AUDIO_CODE,
      'ElevenLabs returned no audio for this text.'
    );
  }

  return convertElevenLabsMp3ToVoiceNote({
    mp3Url: directUrl,
    storage: deps.storage,
    accountId: deps.accountId,
    fetchImpl: deps.fetchImpl,
    decodeMp3: deps.decodeMp3,
  });
}

/**
 * Synthesise `text` to a voice-note audio URL with ElevenLabs — or
 * say plainly why it cannot be done. Same result shape as the
 * Gemini path, so callers swap providers without changing send logic.
 */
export async function synthesizeElevenLabsVoice(
  deps: ElevenLabsTtsDeps
): Promise<TtsSynthesisResult> {
  if (!deps.storage) {
    return failure(
      TTS_UPLOAD_FAILED_CODE,
      'Voice-note storage is unavailable, so the audio cannot be sent.'
    );
  }
  const validated = await validateTtsInput(deps);
  if (!validated.ok) return validated;
  const advanced = advancedOptionsForEngine(
    validated.effectiveEngine,
    deps.advanced
  );
  const key = dedupKey([
    deps.accountId,
    validated.text,
    deps.voiceId,
    validated.effectiveEngine,
    deps.speed ?? 1,
    advanced ? JSON.stringify(advanced) : '',
  ]);
  const existing = inFlightSync.get(key);
  if (existing) return existing;
  const promise = runSyncSynthesis(
    deps,
    validated.text,
    validated.client,
    validated.effectiveEngine,
    advanced
  );
  inFlightSync.set(key, promise);
  promise.finally(() => {
    if (inFlightSync.get(key) === promise) inFlightSync.delete(key);
  });
  return promise;
}

async function runAsyncSynthesis(
  deps: ElevenLabsTtsAsyncDeps,
  text: string,
  client: ElevenLabsClient,
  effectiveEngine: string,
  advanced: ElevenLabsAdvancedOptions | undefined
): Promise<ElevenLabsAsyncResult> {
  try {
    const result = await client.synthesize({
      input: text,
      voiceId: deps.voiceId,
      engine: effectiveEngine,
      speed: deps.speed,
      async: true,
      advanced,
    });
    if (!result.taskId) {
      return failure(
        TTS_PROVIDER_ERROR_CODE,
        'ElevenLabs did not return a job id for the queued generation.'
      );
    }
    return { ok: true, taskId: result.taskId };
  } catch (err) {
    return mapClientError(err);
  }
}

/**
 * Queue a generation (`async: true`) and return its `taskId` for the
 * caller (Worker C) to persist via the jobs table. No audio is
 * fetched here — `waitForElevenLabsTts` polls for it.
 */
export async function synthesizeElevenLabsVoiceAsync(
  deps: ElevenLabsTtsAsyncDeps
): Promise<ElevenLabsAsyncResult> {
  const validated = await validateTtsInput(deps);
  if (!validated.ok) return validated;
  const advanced = advancedOptionsForEngine(
    validated.effectiveEngine,
    deps.advanced
  );
  const key = dedupKey([
    deps.accountId,
    validated.text,
    deps.voiceId,
    validated.effectiveEngine,
    deps.speed ?? 1,
    advanced ? JSON.stringify(advanced) : '',
    'async',
  ]);
  const existing = inFlightAsync.get(key);
  if (existing) return existing;
  const promise = runAsyncSynthesis(
    deps,
    validated.text,
    validated.client,
    validated.effectiveEngine,
    advanced
  );
  inFlightAsync.set(key, promise);
  promise.finally(() => {
    if (inFlightAsync.get(key) === promise) inFlightAsync.delete(key);
  });
  return promise;
}

/**
 * Poll `GET /v1/tts/result/{task_id}` every 2–3 s until the job
 * completes, fails, or the deadline expires. A deadline expiry
 * returns status `'unknown'` — NEVER `'failed'`: the job may still
 * be processing, and the caller offers "Check again" (poll again
 * with the same `taskId`). A `'failed'` status from upstream is
 * terminal, with its error message.
 */
export async function waitForElevenLabsTts(
  client: ElevenLabsClient,
  taskId: string,
  opts: ElevenLabsWaitOptions = {}
): Promise<ElevenLabsWaitResult> {
  const deadlineMs = opts.deadlineMs ?? 60_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 2500;
  const now = opts.now ?? Date.now;
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const startedAt = now();
  for (;;) {
    let result: Awaited<ReturnType<ElevenLabsClient['pollTtsResult']>> | null =
      null;
    try {
      result = await client.pollTtsResult(taskId);
    } catch {
      // Transient poll failure (rate limit, edge block, timeout):
      // keep polling until the deadline, then report 'unknown'.
      result = null;
    }
    if (result?.status === 'completed') {
      return {
        status: 'completed',
        audioUrl: result.audioUrl,
        creditsLeft: result.creditsLeft,
      };
    }
    if (result?.status === 'failed') {
      return {
        status: 'failed',
        error: result.error ?? 'ElevenLabs generation failed.',
      };
    }
    if (now() - startedAt >= deadlineMs) {
      return { status: 'unknown' };
    }
    await sleep(pollIntervalMs);
  }
}
