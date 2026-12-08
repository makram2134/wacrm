/**
 * AI voice clone (Phase 4, feature 9) — replies in the user's own
 * voice.
 *
 * HONEST LIMIT: a clone needs a 1–2 minute voice sample from the
 * user, which has NOT been provided, and no voice-clone provider
 * is wired in either. This module is the plumbing + admin state
 * only: sample validation, status transitions, and the enable
 * gate. `canEnableVoiceClone` is false for every status except
 * `ready`, and nothing in this codebase can ever mark a clone
 * `ready` on its own — readiness requires a real provider
 * confirming the sample. The toggle therefore stays OFF until
 * the user sends his sample AND a provider verifies it.
 *
 * NEVER fake it: no reply is ever sent "in his voice" from a
 * stock voice, a pitch-shifted recording, or any other stand-in.
 */

export type VoiceCloneStatus =
  | 'none'
  | 'sample_needed'
  | 'sample_uploaded'
  | 'ready'

export const VOICE_CLONE_STATUSES: readonly VoiceCloneStatus[] = [
  'none',
  'sample_needed',
  'sample_uploaded',
  'ready',
]

/** The sample the user must send: 1–2 minutes of his own voice.
 *  Up to 3 minutes is accepted so a slightly long take is not
 *  rejected for no reason; under a minute is unusable. */
export const CLONE_SAMPLE_MIN_SECONDS = 60
export const CLONE_SAMPLE_MAX_SECONDS = 180
export const CLONE_SAMPLE_RECOMMENDED_MAX_SECONDS = 120

/** Audio the browser recorder / WhatsApp voice notes produce. */
export const CLONE_SAMPLE_ALLOWED_MIME_TYPES: readonly string[] = [
  'audio/ogg',
  'audio/opus',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/mp4',
  'audio/aac',
]

export function isValidCloneStatus(value: unknown): value is VoiceCloneStatus {
  return (
    typeof value === 'string' &&
    (VOICE_CLONE_STATUSES as readonly string[]).includes(value)
  )
}

/**
 * The enable gate. Only `ready` can speak — a sample on file is
 * NOT enough, because no provider has verified it yet. This is
 * what keeps the toggle OFF without a verified sample.
 */
export function canEnableVoiceClone(status: VoiceCloneStatus): boolean {
  return status === 'ready'
}

export type CloneSampleError =
  | 'sample_duration_required'
  | 'sample_too_short'
  | 'sample_too_long'
  | 'sample_type_unsupported'
  | 'sample_empty'

export function validateCloneSample(input: {
  durationSeconds?: number | null
  mimeType?: string | null
  sizeBytes?: number | null
}): { ok: true } | { ok: false; error: CloneSampleError; message: string } {
  const { durationSeconds, mimeType, sizeBytes } = input
  if (typeof sizeBytes === 'number' && sizeBytes <= 0) {
    return { ok: false, error: 'sample_empty', message: 'The voice sample file is empty.' }
  }
  if (mimeType) {
    const base = mimeType.split(';')[0].trim().toLowerCase()
    if (!CLONE_SAMPLE_ALLOWED_MIME_TYPES.includes(base)) {
      return {
        ok: false,
        error: 'sample_type_unsupported',
        message: `Voice samples must be audio (ogg, mp3, wav, mp4 or aac), not ${base}.`,
      }
    }
  }
  if (durationSeconds === undefined || durationSeconds === null) {
    return {
      ok: false,
      error: 'sample_duration_required',
      message: 'Could not read the sample length — send a 1–2 minute voice recording.',
    }
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds < CLONE_SAMPLE_MIN_SECONDS) {
    return {
      ok: false,
      error: 'sample_too_short',
      message: `The voice sample is too short (${Math.round(durationSeconds)}s) — record 1–2 minutes of your voice.`,
    }
  }
  if (durationSeconds > CLONE_SAMPLE_MAX_SECONDS) {
    return {
      ok: false,
      error: 'sample_too_long',
      message: `The voice sample is too long (${Math.round(durationSeconds)}s) — keep it to 1–2 minutes.`,
    }
  }
  return { ok: true }
}

/**
 * Status after a sample is uploaded. A verified `ready` clone
 * stays ready (a re-upload does not un-verify it); anything else
 * becomes `sample_uploaded` — present, but NOT usable until a
 * provider verifies it.
 */
export function nextCloneStatusAfterSampleUpload(
  current: VoiceCloneStatus,
): VoiceCloneStatus {
  return current === 'ready' ? 'ready' : 'sample_uploaded'
}

/** Agent-facing label for each status — no status ever claims a
 *  clone is speaking when it is not. */
export function cloneStatusLabel(status: VoiceCloneStatus): string {
  switch (status) {
    case 'none':
      return 'No voice sample yet — the clone cannot speak in your voice.'
    case 'sample_needed':
      return 'Voice sample needed — send a 1–2 minute recording of your voice.'
    case 'sample_uploaded':
      return 'Sample uploaded — waiting for a voice-clone provider to verify it. The clone cannot speak yet.'
    case 'ready':
      return 'Voice clone ready — replies can use your voice.'
  }
}
