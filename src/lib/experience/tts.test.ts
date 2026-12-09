import { describe, it, expect, vi } from 'vitest'
import type { ElevenLabsConfig } from '@/lib/elevenlabs/client'
import type { ElevenLabsVoiceRow } from '@/lib/elevenlabs/voices'
import {
  getTtsStatus,
  resolveElevenLabsEngine,
  resolveTtsProvider,
  resolveTtsSynthesis,
  resolveTtsVoice,
  synthesizeVoiceWithFallback,
  validateTtsText,
  isFetchTimeout,
  DEFAULT_TTS_VOICE,
  GEMINI_FEMALE_VOICE,
  GEMINI_TTS_MODEL,
  GEMINI_TTS_MODEL_FAST,
  TTS_MAX_CHARS,
  TTS_NOT_CONFIGURED_CODE,
  TTS_PROVIDER_NOT_SUPPORTED_CODE,
  TTS_AI_UNAVAILABLE_CODE,
  TTS_PROVIDER_ERROR_CODE,
  TTS_PROVIDER_TIMEOUT_CODE,
  TTS_EMPTY_AUDIO_CODE,
  TTS_UPLOAD_FAILED_CODE,
  type TtsStorage,
  type VoiceSettingsRow,
} from './tts'

const GEMINI_SETTINGS: VoiceSettingsRow = {
  tts_enabled: true,
  tts_provider: 'gemini',
  voice_clone_status: 'none',
  clone_sample_url: null,
}

function fakeStorage(): {
  storage: TtsStorage
  uploads: { path: string; ogg: Buffer }[]
} {
  const uploads: { path: string; ogg: Buffer }[] = []
  return {
    uploads,
    storage: {
      async uploadOgg(path: string, ogg: Buffer) {
        uploads.push({ path, ogg })
        return { error: null }
      },
      publicUrl(path: string) {
        return `https://example.supabase.co/storage/v1/object/public/chat-media/${path}`
      },
    },
  }
}

/** 1 frame (20 ms) of 24 kHz sine PCM, base64-encoded like Gemini. */
function pcmBase64(samples = 480): string {
  const pcm = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) {
    pcm.writeInt16LE(
      Math.round(12000 * Math.sin((i * 2 * Math.PI * 440) / 24000)),
      i * 2,
    )
  }
  return pcm.toString('base64')
}

function geminiOkFetch(capture?: { body?: unknown }) {
  return vi.fn(async (_url: string, init: { body?: string }) => {
    if (capture) capture.body = JSON.parse(init.body ?? '{}')
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          { content: { parts: [{ inlineData: { data: pcmBase64() } }] } },
        ],
      }),
    } as unknown as Response
  })
}

describe('resolveTtsVoice', () => {
  it('defaults to the male voice Fenrir', () => {
    expect(resolveTtsVoice(null)).toBe(DEFAULT_TTS_VOICE)
    expect(DEFAULT_TTS_VOICE).toBe('Fenrir')
    expect(resolveTtsVoice(GEMINI_SETTINGS)).toBe('Fenrir')
  })

  it('uses a saved voice name', () => {
    expect(resolveTtsVoice({ ...GEMINI_SETTINGS, voice: 'Charon' })).toBe(
      'Charon',
    )
  })

  it('falls back to Fenrir for an implausible saved voice', () => {
    expect(resolveTtsVoice({ ...GEMINI_SETTINGS, voice: '  ' })).toBe('Fenrir')
    expect(
      resolveTtsVoice({ ...GEMINI_SETTINGS, voice: 'not a voice!' }),
    ).toBe('Fenrir')
  })

  it('prefers a per-reply override (Feature 3: female / random mode)', () => {
    expect(resolveTtsVoice(GEMINI_SETTINGS, 'Aoede')).toBe('Aoede')
    expect(resolveTtsVoice(GEMINI_SETTINGS, GEMINI_FEMALE_VOICE)).toBe('Aoede')
    expect(resolveTtsVoice({ ...GEMINI_SETTINGS, voice: 'Charon' }, 'Aoede')).toBe(
      'Aoede',
    )
  })

  it('ignores an implausible override and falls back to the saved voice', () => {
    expect(
      resolveTtsVoice({ ...GEMINI_SETTINGS, voice: 'Charon' }, 'not a voice!'),
    ).toBe('Charon')
    expect(resolveTtsVoice(GEMINI_SETTINGS, '')).toBe('Fenrir')
  })
})

describe('getTtsStatus', () => {
  it('reports not configured when there are no settings', () => {
    const status = getTtsStatus(null)
    expect(status.configured).toBe(false)
    expect(status.code).toBe(TTS_NOT_CONFIGURED_CODE)
  })

  it('reports not configured when the toggle is off', () => {
    const status = getTtsStatus({
      tts_enabled: false,
      tts_provider: 'gemini',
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
      tts_provider: 'acme',
      voice_clone_status: 'none',
      clone_sample_url: null,
    })
    expect(status.configured).toBe(false)
    expect(status.code).toBe(TTS_PROVIDER_NOT_SUPPORTED_CODE)
  })

  it('reports configured for elevenlabs now that it is wired', () => {
    const status = getTtsStatus({
      tts_enabled: true,
      tts_provider: 'elevenlabs',
      voice_clone_status: 'none',
      clone_sample_url: null,
    })
    expect(status.configured).toBe(true)
    expect(status.provider).toBe('elevenlabs')
    expect(status.code).toBeNull()
    expect(status.message).toContain('ElevenLabs')
  })

  it('reports configured for gemini with the male default voice', () => {
    const status = getTtsStatus(GEMINI_SETTINGS)
    expect(status.configured).toBe(true)
    expect(status.provider).toBe('gemini')
    expect(status.voice).toBe('Fenrir')
    expect(status.code).toBeNull()
    expect(status.message).toContain('Fenrir')
  })

  it('reports the saved voice when one is set', () => {
    const status = getTtsStatus({ ...GEMINI_SETTINGS, voice: 'Charon' })
    expect(status.configured).toBe(true)
    expect(status.voice).toBe('Charon')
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
  const accountId = '11111111-2222-3333-4444-555555555555'
  const aiConfig = { apiKey: 'test-key', baseUrl: null }

  it('never fabricates audio for an unwired provider', async () => {
    const result = await resolveTtsSynthesis({
      settings: {
        tts_enabled: true,
        tts_provider: 'acme',
        voice_clone_status: 'none',
        clone_sample_url: null,
      },
      text: 'Hello',
      aiConfig,
      storage: fakeStorage().storage,
      accountId,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe(TTS_PROVIDER_NOT_SUPPORTED_CODE)
      expect(result.message).toBeTruthy()
    }
  })

  it('returns tts_not_configured with no settings at all', async () => {
    const result = await resolveTtsSynthesis({
      settings: null,
      text: 'Hello',
      aiConfig,
      storage: fakeStorage().storage,
      accountId,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe(TTS_NOT_CONFIGURED_CODE)
  })

  it('returns tts_ai_unavailable when the AI key is missing', async () => {
    const result = await resolveTtsSynthesis({
      settings: GEMINI_SETTINGS,
      text: 'Hello',
      aiConfig: null,
      storage: fakeStorage().storage,
      accountId,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe(TTS_AI_UNAVAILABLE_CODE)
  })

  it('synthesises with the male voice and uploads real Ogg/Opus', async () => {
    const { storage, uploads } = fakeStorage()
    const capture: { body?: unknown } = {}
    const result = await resolveTtsSynthesis({
      settings: GEMINI_SETTINGS,
      text: 'Assalam-o-Alaikum!',
      aiConfig,
      storage,
      accountId,
      fetchImpl: geminiOkFetch(capture) as unknown as typeof fetch,
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.audioUrl).toContain('chat-media')
      expect(result.storagePath).toMatch(
        new RegExp(`^account-${accountId}/\\d+-tts-voice\\.ogg$`),
      )
    }
    // The Gemini request asked for the male voice Fenrir.
    const body = capture.body as {
      generationConfig?: {
        speechConfig?: {
          voiceConfig?: { prebuiltVoiceConfig?: { voiceName?: string } }
        }
      }
    }
    expect(
      body.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig
        ?.voiceName,
    ).toBe('Fenrir')
    // The uploaded bytes are a real Ogg Opus file, not the raw PCM.
    expect(uploads).toHaveLength(1)
    expect(uploads[0].ogg.subarray(0, 4).toString('ascii')).toBe('OggS')
    expect(uploads[0].ogg.includes(Buffer.from('OpusHead'))).toBe(true)
  })

  it('sends the saved voice when one is set', async () => {
    const capture: { body?: unknown } = {}
    const result = await resolveTtsSynthesis({
      settings: { ...GEMINI_SETTINGS, voice: 'Charon' },
      text: 'Hello',
      aiConfig,
      storage: fakeStorage().storage,
      accountId,
      fetchImpl: geminiOkFetch(capture) as unknown as typeof fetch,
    })
    expect(result.ok).toBe(true)
    const body = capture.body as {
      generationConfig?: {
        speechConfig?: {
          voiceConfig?: { prebuiltVoiceConfig?: { voiceName?: string } }
        }
      }
    }
    expect(
      body.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig
        ?.voiceName,
    ).toBe('Charon')
  })

  it('returns tts_provider_error when Gemini fails', async () => {
    const failingFetch = vi.fn(async () => {
      return {
        ok: false,
        status: 400,
        text: async () => 'model not found',
      } as unknown as Response
    })
    const result = await resolveTtsSynthesis({
      settings: GEMINI_SETTINGS,
      text: 'Hello',
      aiConfig,
      storage: fakeStorage().storage,
      accountId,
      fetchImpl: failingFetch as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe(TTS_PROVIDER_ERROR_CODE)
      expect(result.message).toContain('400')
    }
  })

  it('returns tts_empty_audio when Gemini returns no audio', async () => {
    const emptyFetch = vi.fn(async () => {
      return {
        ok: true,
        status: 200,
        json: async () => ({ candidates: [] }),
      } as unknown as Response
    })
    const result = await resolveTtsSynthesis({
      settings: GEMINI_SETTINGS,
      text: 'Hello',
      aiConfig,
      storage: fakeStorage().storage,
      accountId,
      fetchImpl: emptyFetch as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe(TTS_EMPTY_AUDIO_CODE)
  })

  it('returns tts_upload_failed when the bucket upload fails', async () => {
    const failingStorage: TtsStorage = {
      async uploadOgg() {
        return { error: new Error('row-level security') }
      },
      publicUrl(path: string) {
        return `https://example.invalid/${path}`
      },
    }
    const result = await resolveTtsSynthesis({
      settings: GEMINI_SETTINGS,
      text: 'Hello',
      aiConfig,
      storage: failingStorage,
      accountId,
      fetchImpl: geminiOkFetch() as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe(TTS_UPLOAD_FAILED_CODE)
  })

  it('uses the passed model in the endpoint URL (fast model)', async () => {
    let seenUrl = ''
    const captureFetch = vi.fn(async (url: string) => {
      seenUrl = url
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            { content: { parts: [{ inlineData: { data: pcmBase64() } }] } },
          ],
        }),
      } as unknown as Response
    })
    const result = await resolveTtsSynthesis({
      settings: GEMINI_SETTINGS,
      text: 'Hello',
      aiConfig,
      storage: fakeStorage().storage,
      accountId,
      model: GEMINI_TTS_MODEL_FAST,
      fetchImpl: captureFetch as unknown as typeof fetch,
    })
    expect(result.ok).toBe(true)
    expect(seenUrl).toContain(`models/${GEMINI_TTS_MODEL_FAST}:generateContent`)
    expect(seenUrl).not.toContain(GEMINI_TTS_MODEL)
  })

  it('defaults to the 2.5 model when no model is passed (auto-reply unchanged)', async () => {
    let seenUrl = ''
    const captureFetch = vi.fn(async (url: string) => {
      seenUrl = url
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            { content: { parts: [{ inlineData: { data: pcmBase64() } }] } },
          ],
        }),
      } as unknown as Response
    })
    const result = await resolveTtsSynthesis({
      settings: GEMINI_SETTINGS,
      text: 'Hello',
      aiConfig,
      storage: fakeStorage().storage,
      accountId,
      fetchImpl: captureFetch as unknown as typeof fetch,
    })
    expect(result.ok).toBe(true)
    expect(seenUrl).toContain(`models/${GEMINI_TTS_MODEL}:generateContent`)
  })

  it('returns tts_provider_timeout when the Gemini call times out', async () => {
    const timeoutError = new DOMException(
      'The operation timed out.',
      'TimeoutError',
    )
    const timingOutFetch = vi.fn(async () => {
      throw timeoutError
    })
    const result = await resolveTtsSynthesis({
      settings: GEMINI_SETTINGS,
      text: 'Hello',
      aiConfig,
      storage: fakeStorage().storage,
      accountId,
      fetchImpl: timingOutFetch as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe(TTS_PROVIDER_TIMEOUT_CODE)
      expect(result.message).toMatch(/timed out/i)
    }
  })
})

describe('isFetchTimeout', () => {
  it('recognises TimeoutError and AbortError by name', () => {
    expect(
      isFetchTimeout(new DOMException('x', 'TimeoutError')),
    ).toBe(true)
    expect(isFetchTimeout(new DOMException('x', 'AbortError'))).toBe(true)
  })

  it('recognises timeout wording in the message', () => {
    expect(
      isFetchTimeout(new Error('The operation was aborted due to timeout')),
    ).toBe(true)
  })

  it('rejects plain connection errors', () => {
    expect(isFetchTimeout(new Error('fetch failed'))).toBe(false)
    expect(isFetchTimeout(null)).toBe(false)
  })
})

describe('synthesizeVoiceWithFallback (Feature 2)', () => {
  const accountId = '11111111-2222-3333-4444-555555555555'

  it('tries the next key when the first hits a provider error (429 simulation)', async () => {
    const seenKeys: string[] = []
    const flakyFetch = vi.fn(async (_url: string, init: { headers?: Record<string, string> }) => {
      const key = init.headers?.['x-goog-api-key'] ?? ''
      seenKeys.push(key)
      if (key === 'key-1') {
        return {
          ok: false,
          status: 429,
          text: async () => 'quota exceeded',
        } as unknown as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            { content: { parts: [{ inlineData: { data: pcmBase64() } }] } },
          ],
        }),
      } as unknown as Response
    })
    const { storage } = fakeStorage()
    const result = await synthesizeVoiceWithFallback({
      settings: GEMINI_SETTINGS,
      text: 'Hello',
      candidates: [
        { apiKey: 'key-1', baseUrl: null },
        { apiKey: 'key-2', baseUrl: null },
      ],
      storage,
      accountId,
      fetchImpl: flakyFetch as unknown as typeof fetch,
    })
    expect(result.ok).toBe(true)
    expect(seenKeys).toEqual(['key-1', 'key-2'])
  })

  it('does NOT retry when the failure is key-independent (empty audio)', async () => {
    const emptyFetch = vi.fn(async () => {
      return {
        ok: true,
        status: 200,
        json: async () => ({ candidates: [] }),
      } as unknown as Response
    })
    const result = await synthesizeVoiceWithFallback({
      settings: GEMINI_SETTINGS,
      text: 'Hello',
      candidates: [
        { apiKey: 'key-1', baseUrl: null },
        { apiKey: 'key-2', baseUrl: null },
      ],
      storage: fakeStorage().storage,
      accountId,
      fetchImpl: emptyFetch as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe(TTS_EMPTY_AUDIO_CODE)
    expect(emptyFetch).toHaveBeenCalledTimes(1)
  })

  it('does NOT cascade through the pool on a timeout (model is slow, not the key)', async () => {
    const timingOutFetch = vi.fn(async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError')
    })
    const result = await synthesizeVoiceWithFallback({
      settings: GEMINI_SETTINGS,
      text: 'Hello',
      candidates: [
        { apiKey: 'key-1', baseUrl: null },
        { apiKey: 'key-2', baseUrl: null },
        { apiKey: 'key-3', baseUrl: null },
      ],
      storage: fakeStorage().storage,
      accountId,
      fetchImpl: timingOutFetch as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe(TTS_PROVIDER_TIMEOUT_CODE)
    // One attempt only — retrying the pool would burn 30 s per key.
    expect(timingOutFetch).toHaveBeenCalledTimes(1)
  })

  it('passes the model override through to every fallback attempt', async () => {
    const seenUrls: string[] = []
    const flakyFetch = vi.fn(async (url: string, init: { headers?: Record<string, string> }) => {
      seenUrls.push(url)
      const key = init.headers?.['x-goog-api-key'] ?? ''
      if (key === 'key-1') {
        return {
          ok: false,
          status: 429,
          text: async () => 'quota exceeded',
        } as unknown as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            { content: { parts: [{ inlineData: { data: pcmBase64() } }] } },
          ],
        }),
      } as unknown as Response
    })
    const result = await synthesizeVoiceWithFallback({
      settings: GEMINI_SETTINGS,
      text: 'Hello',
      candidates: [
        { apiKey: 'key-1', baseUrl: null },
        { apiKey: 'key-2', baseUrl: null },
      ],
      storage: fakeStorage().storage,
      accountId,
      model: GEMINI_TTS_MODEL_FAST,
      fetchImpl: flakyFetch as unknown as typeof fetch,
    })
    expect(result.ok).toBe(true)
    expect(seenUrls).toHaveLength(2)
    for (const url of seenUrls) {
      expect(url).toContain(`models/${GEMINI_TTS_MODEL_FAST}:generateContent`)
    }
  })

  it('returns tts_ai_unavailable with no candidates', async () => {
    const result = await synthesizeVoiceWithFallback({
      settings: GEMINI_SETTINGS,
      text: 'Hello',
      candidates: [],
      storage: fakeStorage().storage,
      accountId,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe(TTS_AI_UNAVAILABLE_CODE)
  })

  it('synthesises with the per-reply voice override (female mode)', async () => {
    const capture: { body?: unknown } = {}
    const result = await synthesizeVoiceWithFallback({
      settings: GEMINI_SETTINGS,
      text: 'Hello',
      candidates: [{ apiKey: 'key-1', baseUrl: null }],
      storage: fakeStorage().storage,
      accountId,
      voiceOverride: 'Aoede',
      fetchImpl: geminiOkFetch(capture) as unknown as typeof fetch,
    })
    expect(result.ok).toBe(true)
    const body = capture.body as {
      generationConfig?: {
        speechConfig?: {
          voiceConfig?: { prebuiltVoiceConfig?: { voiceName?: string } }
        }
      }
    }
    expect(
      body.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig
        ?.voiceName,
    ).toBe('Aoede')
  })
})

describe('resolveTtsProvider', () => {
  const elevenLabsConfig: ElevenLabsConfig = {
    apiKey: 'el-test-key',
    baseUrl: 'https://elevenlabsofficial.com',
  }

  it("returns 'elevenlabs' when the toggle is on, a key exists, and a registry voice is available", () => {
    expect(
      resolveTtsProvider({
        elevenLabsConfig,
        elevenLabsVoiceId: 'voice-f-1',
        settings: GEMINI_SETTINGS,
      }),
    ).toBe('elevenlabs')
  })

  it("returns 'gemini' when no ElevenLabs key is configured", () => {
    expect(
      resolveTtsProvider({
        elevenLabsConfig: null,
        elevenLabsVoiceId: 'voice-f-1',
        settings: GEMINI_SETTINGS,
      }),
    ).toBe('gemini')
  })

  it("returns 'gemini' when the registry has no voice for the gender", () => {
    expect(
      resolveTtsProvider({
        elevenLabsConfig,
        elevenLabsVoiceId: null,
        settings: GEMINI_SETTINGS,
      }),
    ).toBe('gemini')
    expect(
      resolveTtsProvider({
        elevenLabsConfig,
        elevenLabsVoiceId: '',
        settings: GEMINI_SETTINGS,
      }),
    ).toBe('gemini')
  })

  it("returns 'gemini' when the TTS toggle is off, even with a key and a voice", () => {
    expect(
      resolveTtsProvider({
        elevenLabsConfig,
        elevenLabsVoiceId: 'voice-f-1',
        settings: { ...GEMINI_SETTINGS, tts_enabled: false },
      }),
    ).toBe('gemini')
  })

  it("returns 'gemini' with no voice_settings row at all", () => {
    expect(
      resolveTtsProvider({
        elevenLabsConfig,
        elevenLabsVoiceId: 'voice-f-1',
        settings: null,
      }),
    ).toBe('gemini')
  })

  it("returns 'elevenlabs' even when the saved provider still says gemini (the key + voice are the switch)", () => {
    expect(
      resolveTtsProvider({
        elevenLabsConfig,
        elevenLabsVoiceId: 'voice-m-1',
        settings: { ...GEMINI_SETTINGS, tts_provider: 'gemini' },
      }),
    ).toBe('elevenlabs')
  })
})

describe('resolveElevenLabsEngine', () => {
  function row(overrides: Partial<ElevenLabsVoiceRow>): ElevenLabsVoiceRow {
    return {
      id: 'row-1',
      account_id: 'acc-1',
      gender: 'female',
      voice_id: 'voice-f-1',
      engine: 'el',
      label: null,
      is_default: true,
      created_at: '2026-12-09T00:00:00.000Z',
      updated_at: '2026-12-09T00:00:00.000Z',
      ...overrides,
    }
  }

  it("returns the engine the voice was registered with", () => {
    expect(
      resolveElevenLabsEngine(
        [row({ voice_id: 'voice-f-1', engine: 'cartesia' })],
        'voice-f-1',
      ),
    ).toBe('cartesia')
  })

  it("falls back to 'el' when the voice is not in the registry", () => {
    expect(resolveElevenLabsEngine([row({})], 'voice-unknown')).toBe('el')
  })

  it("falls back to 'el' when the stored engine is not a known engine", () => {
    expect(
      resolveElevenLabsEngine(
        [row({ voice_id: 'voice-f-1', engine: 'mystery' })],
        'voice-f-1',
      ),
    ).toBe('el')
  })
})
