import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { nativeGeminiBase, transcribeVoiceNote } from './transcribe'

describe('nativeGeminiBase', () => {
  it('strips the /openai suffix from the compatible base', () => {
    expect(
      nativeGeminiBase('https://generativelanguage.googleapis.com/v1beta/openai/'),
    ).toBe('https://generativelanguage.googleapis.com/v1beta/')
  })

  it('defaults to the Google native base when none is given', () => {
    expect(nativeGeminiBase(null)).toBe(
      'https://generativelanguage.googleapis.com/v1beta/',
    )
  })
})

describe('transcribeVoiceNote', () => {
  const AUDIO_URL = 'https://example.supabase.co/storage/v1/object/public/flow-media/voice.ogg'
  const BASE_ARGS = {
    apiKey: 'key-1',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    audioUrl: AUDIO_URL,
  }

  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function audioResponse(bytes: Uint8Array): Response {
    return new Response(bytes as unknown as BodyInit, {
      status: 200,
      headers: { 'Content-Type': 'audio/ogg' },
    })
  }

  function geminiResponse(text: string): Response {
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text }] } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }

  it('downloads the audio and returns the transcript', async () => {
    fetchMock
      .mockResolvedValueOnce(audioResponse(new Uint8Array([1, 2, 3, 4])))
      .mockResolvedValueOnce(geminiResponse('TikTok followers chahiye'))

    const transcript = await transcribeVoiceNote(BASE_ARGS)

    expect(transcript).toBe('TikTok followers chahiye')
    // First call downloads the audio file.
    expect(fetchMock.mock.calls[0][0]).toBe(AUDIO_URL)
    // Second call hits the native Gemini endpoint with the audio inline.
    const [url, init] = fetchMock.mock.calls[1]
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
    )
    const body = JSON.parse(init.body as string)
    expect(body.contents[0].parts[0].inlineData.mimeType).toBe('audio/ogg')
    expect(body.contents[0].parts[0].inlineData.data).toBe(
      Buffer.from([1, 2, 3, 4]).toString('base64'),
    )
    expect(init.headers['x-goog-api-key']).toBe('key-1')
  })

  it('throws when the audio download fails', async () => {
    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 404 }))

    await expect(transcribeVoiceNote(BASE_ARGS)).rejects.toThrow(
      /Could not download the voice note/,
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('throws when Gemini returns an empty transcription', async () => {
    fetchMock
      .mockResolvedValueOnce(audioResponse(new Uint8Array([1, 2, 3])))
      .mockResolvedValueOnce(geminiResponse('   '))

    await expect(transcribeVoiceNote(BASE_ARGS)).rejects.toThrow(
      /empty transcription/,
    )
  })

  it('throws when Gemini returns a non-2xx error', async () => {
    fetchMock
      .mockResolvedValueOnce(audioResponse(new Uint8Array([1, 2, 3])))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'bad key' } }), {
          status: 400,
        }),
      )

    await expect(transcribeVoiceNote(BASE_ARGS)).rejects.toThrow()
  })
})
