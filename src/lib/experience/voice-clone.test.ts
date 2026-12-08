import { describe, it, expect } from 'vitest'
import {
  canEnableVoiceClone,
  cloneStatusLabel,
  isValidCloneStatus,
  nextCloneStatusAfterSampleUpload,
  validateCloneSample,
} from './voice-clone'

describe('canEnableVoiceClone', () => {
  it('stays OFF without a sample and with a sample awaiting verification', () => {
    expect(canEnableVoiceClone('none')).toBe(false)
    expect(canEnableVoiceClone('sample_needed')).toBe(false)
    expect(canEnableVoiceClone('sample_uploaded')).toBe(false)
  })

  it('is on only when ready', () => {
    expect(canEnableVoiceClone('ready')).toBe(true)
  })
})

describe('validateCloneSample', () => {
  it('rejects a sample under one minute', () => {
    const result = validateCloneSample({ durationSeconds: 30, mimeType: 'audio/ogg' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('sample_too_short')
  })

  it('accepts a 1–2 minute sample', () => {
    expect(
      validateCloneSample({ durationSeconds: 90, mimeType: 'audio/ogg', sizeBytes: 12345 }),
    ).toEqual({ ok: true })
  })

  it('rejects a sample over three minutes', () => {
    const result = validateCloneSample({ durationSeconds: 240, mimeType: 'audio/ogg' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('sample_too_long')
  })

  it('rejects a non-audio file', () => {
    const result = validateCloneSample({ durationSeconds: 90, mimeType: 'image/png' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('sample_type_unsupported')
  })

  it('requires a readable duration', () => {
    const result = validateCloneSample({ mimeType: 'audio/ogg' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('sample_duration_required')
  })
})

describe('nextCloneStatusAfterSampleUpload', () => {
  it('moves none/sample_needed to sample_uploaded, never straight to ready', () => {
    expect(nextCloneStatusAfterSampleUpload('none')).toBe('sample_uploaded')
    expect(nextCloneStatusAfterSampleUpload('sample_needed')).toBe('sample_uploaded')
    expect(nextCloneStatusAfterSampleUpload('sample_uploaded')).toBe('sample_uploaded')
  })

  it('keeps a ready clone ready', () => {
    expect(nextCloneStatusAfterSampleUpload('ready')).toBe('ready')
  })
})

describe('isValidCloneStatus / cloneStatusLabel', () => {
  it('accepts only the four known statuses', () => {
    expect(isValidCloneStatus('ready')).toBe(true)
    expect(isValidCloneStatus('bogus')).toBe(false)
  })

  it('never claims the clone can speak before it is ready', () => {
    expect(cloneStatusLabel('sample_uploaded')).toContain('cannot speak yet')
    expect(cloneStatusLabel('none')).toContain('cannot speak')
  })
})
