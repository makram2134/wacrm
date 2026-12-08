import { describe, it, expect } from 'vitest'
import {
  getTtsStatus,
  resolveTtsSynthesis,
  validateTtsText,
  TTS_MAX_CHARS,
  TTS_NOT_CONFIGURED_CODE,
  TTS_PROVIDER_NOT_SUPPORTED_CODE,
} from './tts'

describe('getTtsStatus', () => {
  it('reports not configured when there are no settings', () => {
    const status = getTtsStatus(null)
    expect(status.configured).toBe(false)
    expect(status.code).toBe(TTS_NOT_CONFIGURED_CODE)
  })

  it('reports not configured when the toggle is off', () => {
    const status = getTtsStatus({
      tts_enabled: false,
      tts_provider: 'elevenlabs',
      voice_clone_status: 'none',
      clone_sample_url: null,
    })
    expect(status.configured).toBe(false)
    expect(status.code).toBe(TTS_NOT_CONFIGURED_CODE)
  })

  it('reports not configured when no provider is saved', () => {
    const status = getTtsStatus({
      tts_enabled: true,
      tts_provider: null,
      voice_clone_status: 'none',
      clone_sample_url: null,
    })
    expect(status.configured).toBe(false)
    expect(status.code).toBe(TTS_NOT_CONFIGURED_CODE)
  })

  it('reports provider-not-supported for a named but unwired provider', () => {
    const status = getTtsStatus({
      tts_enabled: true,
      tts_provider: 'elevenlabs',
      voice_clone_status: 'none',
      clone_sample_url: null,
    })
    expect(status.configured).toBe(false)
    expect(status.code).toBe(TTS_PROVIDER_NOT_SUPPORTED_CODE)
  })
})

describe('validateTtsText', () => {
  it('rejects empty text', () => {
    expect(validateTtsText('   ')).toEqual({
      ok: false,
      error: 'text is required',
    })
  })

  it('rejects non-string input', () => {
    expect(validateTtsText(42).ok).toBe(false)
  })

  it('rejects text over the voice-note cap', () => {
    expect(validateTtsText('x'.repeat(TTS_MAX_CHARS + 1)).ok).toBe(false)
  })

  it('accepts and trims valid text', () => {
    expect(validateTtsText('  Assalam-o-Alaikum  ')).toEqual({
      ok: true,
      text: 'Assalam-o-Alaikum',
    })
  })
})

describe('resolveTtsSynthesis', () => {
  it('never fabricates audio — always not-configured today', async () => {
    const result = await resolveTtsSynthesis(
      { tts_enabled: true, tts_provider: 'elevenlabs', voice_clone_status: 'none', clone_sample_url: null },
      'Hello',
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe(TTS_PROVIDER_NOT_SUPPORTED_CODE)
      expect(result.message).toBeTruthy()
    }
  })

  it('returns tts_not_configured with no settings at all', async () => {
    const result = await resolveTtsSynthesis(null, 'Hello')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe(TTS_NOT_CONFIGURED_CODE)
  })
})
