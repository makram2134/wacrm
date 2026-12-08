/**
 * TTS voice reply (Phase 4, feature 5) — the agent types a reply
 * and it goes out as a voice note.
 *
 * HONEST LIMIT: no TTS provider is configured in this environment.
 * There is no ElevenLabs / OpenAI / Google TTS key, no synthesis
 * endpoint, and no stored audio. The full plumbing exists
 * (voice_settings row, GET status, POST /api/experience/tts, the
 * composer's "Send as voice" toggle) but `resolveTtsSynthesis`
 * always resolves to `tts_not_configured` until a provider is
 * wired in. NOTHING here fabricates audio: no silent file, no
 * placeholder clip, no fake voice note is ever sent.
 *
 * When a provider IS added, it plugs in at exactly one place:
 * `SUPPORTED_TTS_PROVIDERS` + the synthesis branch in
 * `resolveTtsSynthesis`, which must return a public audio URL in
 * the chat-media bucket so the existing `sendMediaMessage`
 * (`voice: true`) path can send it as a real voice note.
 */

/** No TTS provider is wired in — the list is empty on purpose. */
export const SUPPORTED_TTS_PROVIDERS: readonly string[] = []

/** The agent's reply text is capped so a TTS request stays a
 *  short voice note, not a monologue. */
export const TTS_MAX_CHARS = 1000

export const TTS_NOT_CONFIGURED_CODE = 'tts_not_configured'
export const TTS_PROVIDER_NOT_SUPPORTED_CODE = 'tts_provider_not_supported'

export const TTS_NOT_CONFIGURED_MESSAGE =
  'Text-to-speech is not configured — no TTS provider is set up for this account, so this reply cannot be sent as a voice note.'

export const TTS_PROVIDER_NOT_SUPPORTED_MESSAGE =
  'The saved TTS provider is not supported by this app yet, so this reply cannot be sent as a voice note.'

/** The voice_settings columns the TTS path reads. */
export interface VoiceSettingsRow {
  tts_enabled: boolean | null
  tts_provider: string | null
  voice_clone_status: string | null
  clone_sample_url: string | null
}

export interface TtsStatus {
  configured: boolean
  enabled: boolean
  provider: string | null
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

/**
 * Is TTS usable for this account? Only when the toggle is on AND a
 * provider name is saved AND that provider is one this app knows
 * how to call. Today the supported list is empty, so this is
 * always `configured: false` — that is the honest answer, not a
 * bug to work around by inventing audio.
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
      code: TTS_NOT_CONFIGURED_CODE,
      message: TTS_NOT_CONFIGURED_MESSAGE,
    }
  }
  if (!SUPPORTED_TTS_PROVIDERS.includes(provider)) {
    return {
      configured: false,
      enabled,
      provider,
      code: TTS_PROVIDER_NOT_SUPPORTED_CODE,
      message: TTS_PROVIDER_NOT_SUPPORTED_MESSAGE,
    }
  }
  return {
    configured: true,
    enabled,
    provider,
    code: null,
    message: 'Text-to-speech is ready.',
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
 * Synthesise `text` to a voice-note audio URL — or, today, say
 * plainly that no provider exists. Pure + synchronous-shaped so
 * the route can `await` it the same way once a real provider
 * lands here. Never returns fake audio.
 */
export async function resolveTtsSynthesis(
  settings: VoiceSettingsRow | null,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  text: string,
): Promise<TtsSynthesisResult> {
  const status = getTtsStatus(settings)
  if (!status.configured) {
    return {
      ok: false,
      code: status.code ?? TTS_NOT_CONFIGURED_CODE,
      message: status.message,
    }
  }
  // Unreachable today: SUPPORTED_TTS_PROVIDERS is empty, so
  // getTtsStatus never reports configured. A provider
  // implementation goes here — it must return a real audio URL,
  // never a placeholder.
  return {
    ok: false,
    code: TTS_PROVIDER_NOT_SUPPORTED_CODE,
    message: TTS_PROVIDER_NOT_SUPPORTED_MESSAGE,
  }
}
