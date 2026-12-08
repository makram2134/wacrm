import { AiError } from './types'
import { aiRequestTimeoutMs } from './defaults'
import { providerHttpError, toNetworkError } from './providers/shared'

export interface TranscribeVoiceNoteArgs {
  apiKey: string
  model: string
  /** The account's OpenAI-compatible base URL (e.g. `.../v1beta/openai/`). The native Gemini base is derived from it. */
  baseUrl?: string | null
  /** Public URL of the recorded audio (the Supabase storage URL saved on the message). */
  audioUrl: string
  mimeType?: string
}

/** Gemini `generateContent` accepts inline audio up to 20 MB. Voice notes are capped at 16 MB by Meta, so this is a safety net, not a normal path. */
const MAX_AUDIO_BYTES = 20 * 1024 * 1024

/**
 * Derive the native Gemini REST base (`.../v1beta/`) from the
 * OpenAI-compatible base (`.../v1beta/openai/`). Anything else is used
 * as-is, so a non-Google base simply fails at the fetch below rather
 * than building a nonsense URL.
 */
export function nativeGeminiBase(baseUrl?: string | null): string {
  const raw = (baseUrl || 'https://generativelanguage.googleapis.com/v1beta/openai/').trim()
  const stripped = raw.replace(/\/openai\/?$/, '')
  return stripped.endsWith('/') ? stripped : `${stripped}/`
}

/**
 * Transcribe a customer's voice note with Gemini's native
 * `generateContent` API (audio in, transcript out). The account's
 * OpenAI-compatible endpoint has no audio input, so this is a direct
 * REST call with the same key and model.
 *
 * Returns the transcript in the language spoken — the caller decides
 * the reply language (voice notes are always answered in English).
 * Throws `AiError` on any failure; the caller treats that as "could
 * not hear the voice note" and asks the customer to type instead.
 */
export async function transcribeVoiceNote(
  args: TranscribeVoiceNoteArgs,
): Promise<string> {
  const { apiKey, model, baseUrl, audioUrl } = args
  const mimeType = args.mimeType || 'audio/ogg'
  const timeoutMs = aiRequestTimeoutMs()

  let audioRes: Response
  try {
    audioRes = await fetch(audioUrl, { signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    throw toNetworkError(err)
  }
  if (!audioRes.ok) {
    throw new AiError(`Could not download the voice note (HTTP ${audioRes.status}).`, {
      code: 'voice_download_failed',
      status: 502,
    })
  }
  const bytes = Buffer.from(await audioRes.arrayBuffer())
  if (bytes.length === 0) {
    throw new AiError('The voice note was empty.', { code: 'voice_empty', status: 502 })
  }
  if (bytes.length > MAX_AUDIO_BYTES) {
    throw new AiError('The voice note is too large to transcribe.', {
      code: 'voice_too_large',
      status: 413,
    })
  }

  const endpoint = `${nativeGeminiBase(baseUrl)}models/${encodeURIComponent(model)}:generateContent`
  let res: Response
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
              {
                text: 'Transcribe this voice message exactly, in the language spoken. Output only the transcription, no preamble or explanation.',
              },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw toNetworkError(err)
  }

  if (!res.ok) throw await providerHttpError('Gemini transcription', res)

  const data = (await res.json().catch(() => null)) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[]
  } | null
  const text = (data?.candidates?.[0]?.content?.parts ?? [])
    .map((p) => p.text || '')
    .join('')
    .trim()
  if (!text) {
    throw new AiError('Gemini returned an empty transcription.', {
      code: 'empty_transcription',
    })
  }
  return text
}
