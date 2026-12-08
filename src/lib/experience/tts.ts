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
 */
import { aiRequestTimeoutMs } from '@/lib/ai/defaults'
import { nativeGeminiBase } from '@/lib/ai/transcribe'
import { buildMediaPath } from '@/lib/storage/upload-media'
import { pcm16ToOggOpus } from './opus-ogg'

/** The only TTS provider wired in. */
export const SUPPORTED_TTS_PROVIDERS: readonly string[] = ['gemini']

export const GEMINI_TTS_MODEL = 'gemini-2.5-flash-preview-tts'

/** Deep male voice — the default for every TTS voice note. */
export const DEFAULT_TTS_VOICE = 'Fenrir'

/** Known deep male Gemini prebuilt voices (for settings UI). */
export const GEMINI_MALE_VOICES: readonly string[] = ['Fenrir', 'Charon']

/** The agent's reply text is capped so a TTS request stays a
 *  short voice note, not a monologue. */
export const TTS_MAX_CHARS = 1000

export const TTS_NOT_CONFIGURED_CODE = 'tts_not_configured'
export const TTS_PROVIDER_NOT_SUPPORTED_CODE = 'tts_provider_not_supported'
export const TTS_AI_UNAVAILABLE_CODE = 'tts_ai_unavailable'
export const TTS_PROVIDER_ERROR_CODE = 'tts_provider_error'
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
}

/** Resolve the voice to synthesise with: saved value, else Fenrir. */
export function resolveTtsVoice(settings: VoiceSettingsRow | null): string {
  const saved = typeof settings?.voice === 'string' ? settings.voice.trim() : ''
  // Gemini prebuilt voice names are short ASCII identifiers.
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
  const voice = resolveTtsVoice(settings)
  const endpoint = `${nativeGeminiBase(aiConfig.baseUrl)}models/${GEMINI_TTS_MODEL}:generateContent`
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
  } catch {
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
