/**
 * TTS voice reply (Phase 4, feature 5) — the agent types a reply
 * and it goes out as a voice note.
 *
 * Provider: Gemini TTS, using the SAME key the AI chat already uses
 * (stored encrypted in `ai_configs`, loaded at request time by the
 * route via `loadAiConfig`). No new credential, no new vendor.
 * Model `gemini-2.5-flash-preview-tts` returns 24 kHz 16-bit mono
 * PCM; `pcm16ToOggOpus` converts it to Ogg/Opus in pure JS (no
 * ffmpeg in the serverless runtime) and the result is uploaded to
 * the `chat-media` bucket so the existing `sendMediaMessage`
 * (`voice: true`) path can send it as a real voice note.
 *
 * Default voice is Fenrir — a deep male voice. The saved
 * `voice_settings.voice` overrides it (migration 079); any saved
 * name that is not a plausible Gemini prebuilt voice name falls
 * back to Fenrir rather than blocking the send.
 *
 * Nothing here fabricates audio: when the toggle is off, no
 * provider is saved, the AI key is unavailable, Gemini errors, or
 * the upload fails, the caller gets a plain 503 code — never a
 * silent file, placeholder clip, or fake voice note.
 *
 * ElevenLabs (elevenlabsofficial.com) is the PRIMARY provider
 * when it is configured: `resolveTtsProvider` returns
 * 'elevenlabs' only when the TTS toggle is on AND an ElevenLabs
 * key exists AND a registry voice is saved for the needed gender
 * (see `src/lib/elevenlabs/`); otherwise the Gemini path below
 * runs exactly as before. The Gemini synthesis here is the
 * fallback provider — it keeps the fast model for the composer
 * route (`GEMINI_TTS_MODEL_FAST`) and the 2.5 model for
 * auto-reply.
 */
import { aiRequestTimeoutMs } from '@/lib/ai/defaults'
import { nativeGeminiBase } from '@/lib/ai/transcribe'
import { buildMediaPath } from '@/lib/storage/upload-media'
import type { ElevenLabsConfig } from '@/lib/elevenlabs/client'
import {
  isElevenLabsEngine,
  type ElevenLabsVoiceRow,
} from '@/lib/elevenlabs/voices'
import { pcm16ToOggOpus } from './opus-ogg'

/** The TTS providers wired in (Gemini, plus ElevenLabs when configured). */
export const SUPPORTED_TTS_PROVIDERS: readonly string[] = [
  'gemini',
  'elevenlabs',
]

export const GEMINI_TTS_MODEL = 'gemini-2.5-flash-preview-tts'

/**
 * Faster Gemini TTS model for the owner-composer Send-as-voice path
 * (measured 2026-12-09, exact owner test text, Aoede, from this VM):
 * `gemini-2.5-flash-preview-tts` took 18.4 / 19.3 / 23.0 s per call
 * and timed out (>30 s) in 3 of 7 calls, while this model answered
 * the same text in 4.0 / 4.9 s (short line: 3.2 s), same voice name.
 * The auto-reply path keeps `GEMINI_TTS_MODEL` — only the composer
 * route passes this model (see `model` on `TtsSynthesisDeps`).
 * If this model ever 404s (retired / not enabled for the key), the
 * route retries once with `GEMINI_TTS_MODEL`, so a model rollout
 * never costs the owner a voice note.
 */
export const GEMINI_TTS_MODEL_FAST = 'gemini-3.1-flash-tts-preview'

/** The two TTS providers a reply can be synthesised with. */
export type TtsProvider = 'elevenlabs' | 'gemini'

export interface ResolveTtsProviderInput {
  /** Null when no ElevenLabs key is configured (env or settings). */
  elevenLabsConfig: ElevenLabsConfig | null
  /** Registry voice_id for the needed gender, or null when none. */
  elevenLabsVoiceId: string | null
  /** The account's voice_settings row (the TTS on/off toggle). */
  settings: VoiceSettingsRow | null
}

/**
 * Which TTS provider synthesises this reply — the ONE shared rule
 * for the owner-composer route and the AI auto-reply path.
 *
 * ElevenLabs is the primary, but ONLY when all three hold: the
 * account's TTS toggle is on, an ElevenLabs key is configured, AND
 * a registry voice exists for the needed gender. Before the user
 * attaches the key or names the male/female voices, one of those
 * is missing and the answer is 'gemini' — today's behaviour,
 * unchanged. The saved `tts_provider` value does not gate the
 * switch: it names the legacy Gemini setting, and the ElevenLabs
 * key + registry voice are the switch. A provider-side ElevenLabs
 * failure does NOT fall back to Gemini here — the caller reports
 * it (503 on the composer route, text fallback in auto-reply).
 */
export function resolveTtsProvider(
  input: ResolveTtsProviderInput,
): TtsProvider {
  const { elevenLabsConfig, elevenLabsVoiceId, settings } = input
  if (settings?.tts_enabled !== true) return 'gemini'
  if (!elevenLabsConfig) return 'gemini'
  if (typeof elevenLabsVoiceId !== 'string' || !elevenLabsVoiceId) {
    return 'gemini'
  }
  return 'elevenlabs'
}

/**
 * The engine to synthesise a registry voice with: the engine the
 * voice was registered with, or 'el' when the row is missing or
 * names an engine this app does not know. Pure — no DB, no network.
 */
export function resolveElevenLabsEngine(
  voices: ElevenLabsVoiceRow[],
  voiceId: string,
): string {
  const row = voices.find((v) => v.voice_id === voiceId)
  return row && isElevenLabsEngine(row.engine) ? row.engine : 'el'
}

/** Deep male voice — the default for every TTS voice note. */
export const DEFAULT_TTS_VOICE = 'Fenrir'

/** Known deep male Gemini prebuilt voices (for settings UI). */
export const GEMINI_MALE_VOICES: readonly string[] = ['Fenrir', 'Charon']

/**
 * Female Gemini prebuilt voice for the AI voice-reply system
 * (Feature 3, batch 8 — per-chat Female / Random modes). Aoede is
 * the female counterpart to Fenrir.
 */
export const GEMINI_FEMALE_VOICE = 'Aoede'

/** Known female Gemini prebuilt voices (for settings UI). */
export const GEMINI_FEMALE_VOICES: readonly string[] = ['Aoede', 'Kore', 'Sulafat']

/** The agent's reply text is capped so a TTS request stays a
 *  short voice note, not a monologue. */
export const TTS_MAX_CHARS = 1000

export const TTS_NOT_CONFIGURED_CODE = 'tts_not_configured'
export const TTS_PROVIDER_NOT_SUPPORTED_CODE = 'tts_provider_not_supported'
export const TTS_AI_UNAVAILABLE_CODE = 'tts_ai_unavailable'
export const TTS_PROVIDER_ERROR_CODE = 'tts_provider_error'
/**
 * The Gemini call itself never came back (AbortSignal timeout /
 * network abort). Kept distinct from `tts_provider_error` on purpose:
 * a timeout means the MODEL is slow, not the key — retrying the whole
 * key pool on it just burns 30 s per key (measured: 6 pool keys could
 * turn one slow call into ~210 s of waiting). The fallback loop only
 * retries another key on `tts_provider_error` (fast key-specific
 * failures: 429 / auth / 5xx responses); a timeout fails fast.
 */
export const TTS_PROVIDER_TIMEOUT_CODE = 'tts_provider_timeout'
export const TTS_EMPTY_AUDIO_CODE = 'tts_empty_audio'
export const TTS_ENCODE_FAILED_CODE = 'tts_encode_failed'
export const TTS_UPLOAD_FAILED_CODE = 'tts_upload_failed'

export const TTS_NOT_CONFIGURED_MESSAGE =
  'Text-to-speech is not configured — no TTS provider is set up for this account, so this reply cannot be sent as a voice note.'

export const TTS_PROVIDER_NOT_SUPPORTED_MESSAGE =
  'The saved TTS provider is not supported by this app yet, so this reply cannot be sent as a voice note.'

export const TTS_AI_UNAVAILABLE_MESSAGE =
  'The AI key is not available for this account, so a voice note cannot be generated right now.'

/** The voice_settings columns the TTS path reads. */
export interface VoiceSettingsRow {
  tts_enabled: boolean | null
  tts_provider: string | null
  voice_clone_status: string | null
  clone_sample_url: string | null
  /** Gemini prebuilt voice name (migration 079); null = default. */
  voice?: string | null
}

export interface TtsStatus {
  configured: boolean
  enabled: boolean
  provider: string | null
  /** Effective voice (saved value, else the male default). */
  voice: string | null
  /** Machine code when not configured, else null. */
  code: string | null
  /** Human-readable explanation, safe to show the agent. */
  message: string
}

export type TtsSynthesisResult =
  | {
      ok: true
      /** Public URL of the synthesised audio (chat-media bucket). */
      audioUrl: string
      /** Storage object path, so the caller can GC it if the send fails. */
      storagePath: string
    }
  | { ok: false; code: string; message: string }

/** Minimal AI-config shape the synthesis needs (from loadAiConfig). */
export interface TtsAiConfig {
  apiKey: string
  baseUrl?: string | null
}

/** Minimal storage surface the synthesis needs (chat-media bucket). */
export interface TtsStorage {
  uploadOgg(path: string, ogg: Buffer): Promise<{ error: Error | null }>
  publicUrl(path: string): string
}

export interface TtsSynthesisDeps {
  settings: VoiceSettingsRow | null
  text: string
  /** Null when the account has no usable AI key. */
  aiConfig: TtsAiConfig | null
  /** Null when storage is unavailable (tests may pass null). */
  storage: TtsStorage | null
  accountId: string
  fetchImpl?: typeof fetch
  /**
   * Per-reply voice override (Feature 3, batch 8 — the per-chat
   * voice mode picks the voice for this one reply). A valid Gemini
   * voice name wins over the saved `voice_settings.voice`; an
   * invalid/empty value falls back to the saved voice, then Fenrir.
   */
  voiceOverride?: string | null
  /**
   * Gemini TTS model to synthesise with. Defaults to
   * `GEMINI_TTS_MODEL` (`gemini-2.5-flash-preview-tts`) — the
   * auto-reply path passes nothing, so its model never changes.
   * The owner-composer route passes `GEMINI_TTS_MODEL_FAST`
   * (measured ~4 s vs ~20 s on the same text/voice).
   */
  model?: string | null
}

/**
 * Resolve the voice to synthesise with: per-reply override first,
 * then the saved value, else Fenrir.
 */
export function resolveTtsVoice(
  settings: VoiceSettingsRow | null,
  voiceOverride?: string | null,
): string {
  const override =
    typeof voiceOverride === 'string' ? voiceOverride.trim() : ''
  // Gemini prebuilt voice names are short ASCII identifiers.
  if (/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(override)) return override
  const saved = typeof settings?.voice === 'string' ? settings.voice.trim() : ''
  if (/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(saved)) return saved
  return DEFAULT_TTS_VOICE
}

/**
 * Is TTS usable for this account? Only when the toggle is on AND a
 * provider name is saved AND that provider is one this app knows
 * how to call. The AI key itself is checked at synthesis time, not
 * here — this status is deliberately settings-only.
 */
export function getTtsStatus(settings: VoiceSettingsRow | null): TtsStatus {
  const provider =
    typeof settings?.tts_provider === 'string'
      ? settings.tts_provider.trim()
      : ''
  const enabled = settings?.tts_enabled === true
  if (!enabled || !provider) {
    return {
      configured: false,
      enabled,
      provider: provider || null,
      voice: null,
      code: TTS_NOT_CONFIGURED_CODE,
      message: TTS_NOT_CONFIGURED_MESSAGE,
    }
  }
  if (!SUPPORTED_TTS_PROVIDERS.includes(provider)) {
    return {
      configured: false,
      enabled,
      provider,
      voice: null,
      code: TTS_PROVIDER_NOT_SUPPORTED_CODE,
      message: TTS_PROVIDER_NOT_SUPPORTED_MESSAGE,
    }
  }
  const voice = resolveTtsVoice(settings)
  if (provider === 'elevenlabs') {
    return {
      configured: true,
      enabled,
      provider,
      voice,
      code: null,
      message: 'Text-to-speech is ready (ElevenLabs).',
    }
  }
  return {
    configured: true,
    enabled,
    provider,
    voice,
    code: null,
    message: `Text-to-speech is ready (Gemini · ${voice}, male voice).`,
  }
}

/** Validate the reply text before any synthesis is attempted. */
export function validateTtsText(
  text: unknown,
): { ok: true; text: string } | { ok: false; error: string } {
  if (typeof text !== 'string' || !text.trim()) {
    return { ok: false, error: 'text is required' }
  }
  const trimmed = text.trim()
  if (trimmed.length > TTS_MAX_CHARS) {
    return {
      ok: false,
      error: `text is too long for a voice note (max ${TTS_MAX_CHARS} characters)`,
    }
  }
  return { ok: true, text: trimmed }
}

/**
 * True when a fetch failure is a timeout/abort rather than a
 * connection error: `AbortSignal.timeout` rejects with a DOMException
 * named `TimeoutError` (undici/Node), a manual abort with `AbortError`,
 * and some runtimes surface it only in the message.
 */
export function isFetchTimeout(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { name?: unknown; message?: unknown }
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true
  return (
    typeof err.message === 'string' &&
    /timed? ?out|aborted/i.test(err.message)
  )
}

/**
 * Synthesise `text` to a voice-note audio URL with the male Gemini
 * voice — or say plainly why it cannot be done. Never returns fake
 * audio: every failure is a `{ ok: false, code, message }`.
 */
export async function resolveTtsSynthesis(
  deps: TtsSynthesisDeps,
): Promise<TtsSynthesisResult> {
  const { settings, text, aiConfig, storage, accountId } = deps
  const fetchImpl = deps.fetchImpl ?? fetch
  const status = getTtsStatus(settings)
  if (!status.configured) {
    return {
      ok: false,
      code: status.code ?? TTS_NOT_CONFIGURED_CODE,
      message: status.message,
    }
  }
  if (!aiConfig?.apiKey) {
    return {
      ok: false,
      code: TTS_AI_UNAVAILABLE_CODE,
      message: TTS_AI_UNAVAILABLE_MESSAGE,
    }
  }
  if (!storage) {
    return {
      ok: false,
      code: TTS_UPLOAD_FAILED_CODE,
      message: 'Voice-note storage is unavailable, so the audio cannot be sent.',
    }
  }
  const voice = resolveTtsVoice(settings, deps.voiceOverride)
  const model =
    typeof deps.model === 'string' && deps.model.trim()
      ? deps.model.trim()
      : GEMINI_TTS_MODEL
  const endpoint = `${nativeGeminiBase(aiConfig.baseUrl)}models/${model}:generateContent`
  let res: Response
  try {
    res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': aiConfig.apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
          },
        },
      }),
      signal: AbortSignal.timeout(aiRequestTimeoutMs()),
    })
  } catch (err) {
    // A timeout/abort is NOT a key problem — the model was slow, so
    // another key would wait just as long (see TTS_PROVIDER_TIMEOUT_CODE).
    if (isFetchTimeout(err)) {
      return {
        ok: false,
        code: TTS_PROVIDER_TIMEOUT_CODE,
        message:
          'Gemini TTS timed out while generating the voice note — try again.',
      }
    }
    return {
      ok: false,
      code: TTS_PROVIDER_ERROR_CODE,
      message: 'Gemini TTS could not be reached — check the connection and try again.',
    }
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200)
    return {
      ok: false,
      code: TTS_PROVIDER_ERROR_CODE,
      message: `Gemini TTS failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}.`,
    }
  }
  const data = (await res.json().catch(() => null)) as {
    candidates?: { content?: { parts?: { inlineData?: { data?: string } }[] } }[]
  } | null
  const base64 = data?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data
  const pcm = base64 ? Buffer.from(base64, 'base64') : Buffer.alloc(0)
  if (pcm.length === 0) {
    return {
      ok: false,
      code: TTS_EMPTY_AUDIO_CODE,
      message: 'Gemini TTS returned no audio for this text.',
    }
  }
  let ogg: Buffer
  try {
    ogg = pcm16ToOggOpus(pcm)
  } catch {
    return {
      ok: false,
      code: TTS_ENCODE_FAILED_CODE,
      message: 'The synthesised audio could not be encoded as a voice note.',
    }
  }
  const storagePath = buildMediaPath(accountId, 'tts-voice.ogg', Date.now())
  const { error } = await storage.uploadOgg(storagePath, ogg)
  if (error) {
    return {
      ok: false,
      code: TTS_UPLOAD_FAILED_CODE,
      message: `The voice note could not be uploaded (${error.message}).`,
    }
  }
  return { ok: true, audioUrl: storage.publicUrl(storagePath), storagePath }
}

// ============================================================
// Key-pool fallback for TTS (Feature 2, batch 8)
// ============================================================

export interface TtsPoolCandidate extends TtsAiConfig {
  /** Pool key id, or null for the account's primary key. */
  poolKeyId?: string | null
}

/**
 * Synthesise with the first candidate key that works.
 *
 * Tries each candidate (primary first, then the account's Gemini
 * pool keys, in the order the caller built) with
 * `resolveTtsSynthesis` and stops at the first success. Only a
 * provider-side failure (`tts_provider_error` — 429/quota/auth/5xx
 * from Gemini) tries the next key; a settings problem, an empty
 * response, an encode failure, or an upload failure is the same on
 * every key, so it returns immediately instead of burning quota on
 * the whole pool. Bounded: at most `candidates.length` attempts.
 *
 * Never returns fake audio: every failure is a `{ ok: false, code,
 * message }` — the caller (auto-reply / TTS route) falls back to
 * text only when the chat's voice mode allows it, and otherwise
 * leaves the reply unsent for a human.
 */
export async function synthesizeVoiceWithFallback(deps: {
  settings: VoiceSettingsRow | null
  text: string
  candidates: TtsPoolCandidate[]
  storage: TtsStorage | null
  accountId: string
  voiceOverride?: string | null
  fetchImpl?: typeof fetch
  /**
   * Gemini TTS model for every attempt. Defaults to
   * `GEMINI_TTS_MODEL`; the owner-composer route passes
   * `GEMINI_TTS_MODEL_FAST`. Auto-reply passes nothing.
   */
  model?: string | null
}): Promise<TtsSynthesisResult> {
  let lastFailure: TtsSynthesisResult | null = null
  for (const candidate of deps.candidates) {
    const result = await resolveTtsSynthesis({
      settings: deps.settings,
      text: deps.text,
      aiConfig: { apiKey: candidate.apiKey, baseUrl: candidate.baseUrl },
      storage: deps.storage,
      accountId: deps.accountId,
      voiceOverride: deps.voiceOverride,
      fetchImpl: deps.fetchImpl,
      model: deps.model,
    })
    if (result.ok) return result
    lastFailure = result
    // Only a provider-side failure can differ per key. Everything
    // else (not configured, empty audio, encode/upload failure) is
    // key-independent — retrying would just repeat it. A timeout
    // (`tts_provider_timeout`) is also key-independent — the model
    // was slow, so the next key would wait just as long.
    if (result.code !== TTS_PROVIDER_ERROR_CODE) return result
  }
  return (
    lastFailure ?? {
      ok: false,
      code: TTS_AI_UNAVAILABLE_CODE,
      message: TTS_AI_UNAVAILABLE_MESSAGE,
    }
  )
}
