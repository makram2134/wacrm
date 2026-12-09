import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { ElevenLabsError } from './client';
import type { ElevenLabsClient } from './client';
import {
  ELEVENLABS_CHAR_LIMIT_CODE,
  ELEVENLABS_CREDITS_EXHAUSTED_CODE,
  ELEVENLABS_FALLBACK_CHAR_LIMIT,
  ELEVENLABS_LATIN_ONLY_CODE,
  ELEVENLABS_VOICE_NOT_FOUND_CODE,
  clearElevenLabsTtsInFlight,
  convertElevenLabsMp3ToVoiceNote,
  synthesizeElevenLabsVoice,
  synthesizeElevenLabsVoiceAsync,
  waitForElevenLabsTts,
  type ElevenLabsMp3ConvertDeps,
  type ElevenLabsTtsAsyncDeps,
  type ElevenLabsTtsDeps,
} from './tts';
import {
  TTS_EMPTY_AUDIO_CODE,
  TTS_ENCODE_FAILED_CODE,
  TTS_PROVIDER_ERROR_CODE,
  TTS_PROVIDER_TIMEOUT_CODE,
  TTS_UPLOAD_FAILED_CODE,
  type TtsStorage,
} from '@/lib/experience/tts';

const CONFIG = {
  apiKey: 'ELEVENLABS_API_KEY_PLACEHOLDER',
  baseUrl: 'https://elevenlabsofficial.com',
};

function fixtureMp3(name: string): Buffer {
  return readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url));
}

function fakeStorage(): {
  storage: TtsStorage;
  uploads: { path: string; ogg: Buffer }[];
} {
  const uploads: { path: string; ogg: Buffer }[] = [];
  return {
    uploads,
    storage: {
      async uploadOgg(path: string, ogg: Buffer) {
        uploads.push({ path, ogg });
        return { error: null };
      },
      publicUrl(path: string) {
        return `https://example.supabase.co/storage/v1/object/public/chat-media/${path}`;
      },
    },
  };
}

/** A fake client whose methods tests control precisely. */
function fakeClient(overrides: Partial<ElevenLabsClient> = {}): {
  client: ElevenLabsClient;
  calls: { synthesize: unknown[]; poll: string[] };
} {
  const calls: { synthesize: unknown[]; poll: string[] } = {
    synthesize: [],
    poll: [],
  };
  const client = {
    getMe: async () => ({ charsPerGeneration: 5000 }),
    synthesize: async (input: unknown) => {
      calls.synthesize.push(input);
      return { directUrl: 'https://cdn.example/audio.mp3' };
    },
    pollTtsResult: async (taskId: string) => {
      calls.poll.push(taskId);
      return { status: 'processing' as const };
    },
    listLibraryVoices: async () => ({ voices: [] }),
    listMyVoices: async () => ({ voices: [] }),
    uploadSample: async () => ({}),
    ...overrides,
  } as unknown as ElevenLabsClient;
  return { client, calls };
}

function baseDeps(overrides: Partial<ElevenLabsTtsDeps> = {}): {
  deps: ElevenLabsTtsDeps;
  uploads: { path: string; ogg: Buffer }[];
} {
  const { storage, uploads } = fakeStorage();
  const { client } = fakeClient();
  return {
    uploads,
    deps: {
      config: CONFIG,
      text: 'Hello, how can I help you today?',
      voiceId: 'voice-1',
      engine: 'el',
      storage,
      accountId: 'account-1',
      client,
      ...overrides,
    },
  };
}

beforeEach(() => {
  clearElevenLabsTtsInFlight();
});

describe('input validation', () => {
  it('rejects empty text and missing voice/engine without calling upstream', async () => {
    const { client, calls } = fakeClient();
    const { storage } = fakeStorage();
    for (const patch of [{ text: '   ' }, { voiceId: '' }, { engine: '' }]) {
      const result = await synthesizeElevenLabsVoice({
        config: CONFIG,
        text: 'hello',
        voiceId: 'v1',
        engine: 'el',
        storage,
        accountId: 'a1',
        client,
        ...patch,
      });
      expect(result.ok).toBe(false);
    }
    expect(calls.synthesize).toHaveLength(0);
  });

  it('rejects a missing API key as not configured', async () => {
    const { deps } = baseDeps({
      config: { apiKey: '', baseUrl: 'https://elevenlabsofficial.com' },
    });
    const result = await synthesizeElevenLabsVoice(deps);
    expect(result).toEqual({
      ok: false,
      code: 'elevenlabs_not_configured',
      message: expect.stringContaining('not configured'),
    });
  });

  it('enforces the /v1/me chars_per_generation limit', async () => {
    const { client } = fakeClient({
      getMe: async () => ({ charsPerGeneration: 10 }),
    });
    const { deps } = baseDeps({
      text: 'this text is longer than ten characters',
      client,
    });
    const result = await synthesizeElevenLabsVoice(deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe(ELEVENLABS_CHAR_LIMIT_CODE);
  });

  it('falls back to the safe local cap when /v1/me is unreachable', async () => {
    const { client } = fakeClient({
      getMe: async () => {
        throw new ElevenLabsError({
          status: 0,
          code: 'elevenlabs_network_error',
          message: 'down',
          retryable: true,
        });
      },
    });
    const { deps } = baseDeps({
      text: 'x'.repeat(ELEVENLABS_FALLBACK_CHAR_LIMIT + 1),
      client,
    });
    const result = await synthesizeElevenLabsVoice(deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(ELEVENLABS_CHAR_LIMIT_CODE);
      expect(result.message).toContain(String(ELEVENLABS_FALLBACK_CHAR_LIMIT));
    }
  });

  it('Cartesia rejects Urdu/Arabic-script text before submitting', async () => {
    const { client, calls } = fakeClient();
    const { deps } = baseDeps({
      text: 'سلام، آپ کیسے ہیں؟',
      engine: 'cartesia',
      client,
    });
    const result = await synthesizeElevenLabsVoice(deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(ELEVENLABS_LATIN_ONLY_CODE);
      expect(result.message).toMatch(/Cartesia.*Latin/i);
    }
    expect(calls.synthesize).toHaveLength(0);
  });

  it('Cartesia rejects Cyrillic but accepts Latin text with accents', async () => {
    const { client, calls } = fakeClient();
    const { storage } = fakeStorage();
    const cyrillic = await synthesizeElevenLabsVoice({
      config: CONFIG,
      text: 'Привет, как дела?',
      voiceId: 'v1',
      engine: 'cartesia',
      storage,
      accountId: 'a1',
      client,
    });
    expect(cyrillic.ok).toBe(false);
    if (!cyrillic.ok) expect(cyrillic.code).toBe(ELEVENLABS_LATIN_ONLY_CODE);
    expect(calls.synthesize).toHaveLength(0);

    const latin = await synthesizeElevenLabsVoice({
      config: CONFIG,
      text: 'Bonjour, ça va? Über alles.',
      voiceId: 'v1',
      engine: 'cartesia',
      storage,
      accountId: 'a1',
      client,
    });
    // Passes validation (fails later only if the fake audio fetch
    // is unmocked — here the fake client has no fetchImpl, so the
    // real fetch of the fake direct_url fails as a provider error,
    // which still proves validation passed).
    expect(latin.ok).toBe(false);
    if (!latin.ok) expect(latin.code).toBe(TTS_PROVIDER_ERROR_CODE);
    expect(calls.synthesize).toHaveLength(1);
  });

  it('passes voice_id byte-for-byte, weird prefix and punctuation included', async () => {
    const weirdId = 'el_voice-123.abc/def?x=1&y=2';
    const { client, calls } = fakeClient();
    const { deps } = baseDeps({ voiceId: weirdId, client });
    // Stub the direct_url fetch so the flow reaches the client call
    // and fails only at audio download, after capture.
    deps.fetchImpl = (async () => {
      throw new Error('no network in this test');
    }) as unknown as typeof fetch;
    const result = await synthesizeElevenLabsVoice(deps);
    expect(result.ok).toBe(false);
    expect(calls.synthesize).toHaveLength(1);
    const sent = calls.synthesize[0] as { voiceId: string };
    expect(sent.voiceId).toBe(weirdId);
  });
});

describe('sync synthesis (mocked network, REAL mp3 decode)', () => {
  /** Full-stack mock: /v1/me + /v1/tts + direct_url MP3 bytes. */
  function networkFetch(mp3: Buffer): typeof fetch {
    return (async (url: string | URL) => {
      const href = String(url);
      if (href.endsWith('/v1/me')) {
        return new Response(
          JSON.stringify({ chars_per_generation: 5000, credits: 100 }),
          { headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (href.endsWith('/v1/tts')) {
        return new Response(
          JSON.stringify({
            task_id: 'task-1',
            direct_url: 'https://cdn.example/audio.mp3',
          }),
          { headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (href === 'https://cdn.example/audio.mp3') {
        return new Response(new Uint8Array(mp3), {
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }
      throw new Error(`unexpected fetch: ${href}`);
    }) as unknown as typeof fetch;
  }

  it('succeeds end to end: MP3 -> Ogg/Opus -> chat-media upload', async () => {
    const { storage, uploads } = fakeStorage();
    const result = await synthesizeElevenLabsVoice({
      config: CONFIG,
      text: 'Hello there',
      voiceId: 'voice-1',
      engine: 'el',
      storage,
      accountId: 'account-1',
      fetchImpl: networkFetch(fixtureMp3('test-tone-44100.mp3')),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.audioUrl).toContain('chat-media/account-account-1/');
      expect(result.storagePath).toContain('tts-voice.ogg');
    }
    expect(uploads).toHaveLength(1);
    expect(uploads[0].ogg.subarray(0, 4).toString('ascii')).toBe('OggS');
    expect(uploads[0].path).toContain('account-account-1');
  });

  it('returns no fake audio when the direct_url fetch fails', async () => {
    const { storage, uploads } = fakeStorage();
    const failingFetch = (async (url: string | URL) => {
      const href = String(url);
      if (href.endsWith('/v1/me')) {
        return new Response(JSON.stringify({ chars_per_generation: 5000 }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (href.endsWith('/v1/tts')) {
        return new Response(
          JSON.stringify({ direct_url: 'https://cdn.example/audio.mp3' }),
          { headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('gone', { status: 500 });
    }) as unknown as typeof fetch;
    const result = await synthesizeElevenLabsVoice({
      config: CONFIG,
      text: 'Hello there',
      voiceId: 'voice-1',
      engine: 'el',
      storage,
      accountId: 'account-1',
      fetchImpl: failingFetch,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe(TTS_PROVIDER_ERROR_CODE);
    expect(uploads).toHaveLength(0);
  });

  it('maps 402 to credits-exhausted and 404 to voice-not-found', async () => {
    for (const [status, code] of [
      [402, ELEVENLABS_CREDITS_EXHAUSTED_CODE],
      [404, ELEVENLABS_VOICE_NOT_FOUND_CODE],
    ] as const) {
      clearElevenLabsTtsInFlight();
      const errorFetch = (async (url: string | URL) => {
        const href = String(url);
        if (href.endsWith('/v1/me')) {
          return new Response(JSON.stringify({ chars_per_generation: 5000 }), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: 'upstream' }), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;
      const { storage, uploads } = fakeStorage();
      const result = await synthesizeElevenLabsVoice({
        config: CONFIG,
        text: `text for ${status}`,
        voiceId: 'voice-1',
        engine: 'el',
        storage,
        accountId: 'account-1',
        fetchImpl: errorFetch,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe(code);
      expect(uploads).toHaveLength(0);
    }
  });

  it('maps a decode failure to encode-failed and an upload failure to upload-failed', async () => {
    const { client } = fakeClient();
    const { storage } = fakeStorage();
    const decodeFails = await synthesizeElevenLabsVoice({
      config: CONFIG,
      text: 'hello decode',
      voiceId: 'v1',
      engine: 'el',
      storage,
      accountId: 'a1',
      client,
      fetchImpl: (async () =>
        new Response(new Uint8Array([0, 1, 2, 3]), {
          headers: { 'Content-Type': 'audio/mpeg' },
        })) as unknown as typeof fetch,
    });
    expect(decodeFails.ok).toBe(false);
    if (!decodeFails.ok) expect(decodeFails.code).toBe(TTS_ENCODE_FAILED_CODE);

    const failingStorage: TtsStorage = {
      async uploadOgg() {
        return { error: new Error('bucket down') };
      },
      publicUrl: (p: string) => `https://example.co/${p}`,
    };
    const uploadFails = await synthesizeElevenLabsVoice({
      config: CONFIG,
      text: 'hello upload',
      voiceId: 'v1',
      engine: 'el',
      storage: failingStorage,
      accountId: 'a1',
      client,
      fetchImpl: (async () =>
        new Response(new Uint8Array(fixtureMp3('test-tone-24000.mp3')), {
          headers: { 'Content-Type': 'audio/mpeg' },
        })) as unknown as typeof fetch,
    });
    expect(uploadFails.ok).toBe(false);
    if (!uploadFails.ok) expect(uploadFails.code).toBe(TTS_UPLOAD_FAILED_CODE);
  });

  it('maps a missing direct_url to empty-audio, never a fake clip', async () => {
    const { client } = fakeClient({
      synthesize: async () => ({}),
    });
    const { storage, uploads } = fakeStorage();
    const result = await synthesizeElevenLabsVoice({
      config: CONFIG,
      text: 'hello empty',
      voiceId: 'v1',
      engine: 'el',
      storage,
      accountId: 'a1',
      client,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe(TTS_EMPTY_AUDIO_CODE);
    expect(uploads).toHaveLength(0);
  });

  it('two concurrent identical calls make ONE upstream POST', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client, calls } = fakeClient({
      synthesize: async (input: unknown) => {
        calls.synthesize.push(input);
        await gate;
        return { directUrl: 'https://cdn.example/audio.mp3' };
      },
    });
    const { storage } = fakeStorage();
    const mp3 = fixtureMp3('test-tone-24000.mp3');
    const fetchImpl = (async () =>
      new Response(new Uint8Array(mp3), {
        headers: { 'Content-Type': 'audio/mpeg' },
      })) as unknown as typeof fetch;
    const deps: ElevenLabsTtsDeps = {
      config: CONFIG,
      text: 'same text twice',
      voiceId: 'v1',
      engine: 'el',
      storage,
      accountId: 'a1',
      client,
      fetchImpl,
    };
    const p1 = synthesizeElevenLabsVoice(deps);
    const p2 = synthesizeElevenLabsVoice(deps);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls.synthesize).toHaveLength(1);
    expect(r1).toEqual(r2);
    expect(r1.ok).toBe(true);
  });
});

describe('convertElevenLabsMp3ToVoiceNote (async poll path)', () => {
  function mp3Fetch(mp3: Buffer): typeof fetch {
    return (async () =>
      new Response(new Uint8Array(mp3), {
        headers: { 'Content-Type': 'audio/mpeg' },
      })) as unknown as typeof fetch;
  }

  function baseConvert(
    overrides: Partial<ElevenLabsMp3ConvertDeps> = {}
  ): {
    deps: ElevenLabsMp3ConvertDeps;
    uploads: { path: string; ogg: Buffer }[];
  } {
    const { storage, uploads } = fakeStorage();
    return {
      uploads,
      deps: {
        mp3Url: 'https://cdn.example/audio.mp3',
        storage,
        accountId: 'account-1',
        fetchImpl: mp3Fetch(fixtureMp3('test-tone-44100.mp3')),
        ...overrides,
      },
    };
  }

  it('converts a provider MP3 URL to a chat-media Ogg voice note (REAL decode + encode)', async () => {
    const { deps, uploads } = baseConvert();
    const result = await convertElevenLabsMp3ToVoiceNote(deps);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.audioUrl).toContain('chat-media/account-account-1/');
      expect(result.audioUrl).toContain('tts-voice.ogg');
      expect(result.audioUrl).not.toContain('.mp3');
      expect(result.storagePath).toContain('tts-voice.ogg');
    }
    expect(uploads).toHaveLength(1);
    expect(uploads[0].ogg.subarray(0, 4).toString('ascii')).toBe('OggS');
    expect(uploads[0].path).toContain('account-account-1');
  });

  it('returns a specific failure (never an MP3 URL) when the MP3 fetch fails', async () => {
    const { deps, uploads } = baseConvert({
      fetchImpl: (async () =>
        new Response('gone', { status: 500 })) as unknown as typeof fetch,
    });
    const result = await convertElevenLabsMp3ToVoiceNote(deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(TTS_PROVIDER_ERROR_CODE);
      expect(result.message).toContain('could not be downloaded');
    }
    expect(uploads).toHaveLength(0);
  });

  it('returns a specific failure when the MP3 cannot be decoded', async () => {
    const { deps, uploads } = baseConvert({
      decodeMp3: async () => {
        throw new Error('not an mp3');
      },
    });
    const result = await convertElevenLabsMp3ToVoiceNote(deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(TTS_ENCODE_FAILED_CODE);
      expect(result.message).toContain('could not be decoded');
    }
    expect(uploads).toHaveLength(0);
  });

  it('returns a specific failure when the chat-media upload fails', async () => {
    const failingStorage: TtsStorage = {
      async uploadOgg() {
        return { error: new Error('bucket down') };
      },
      publicUrl: (p: string) => `https://example.co/${p}`,
    };
    const { deps, uploads } = baseConvert({ storage: failingStorage });
    const result = await convertElevenLabsMp3ToVoiceNote(deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(TTS_UPLOAD_FAILED_CODE);
      expect(result.message).toContain('could not be uploaded');
    }
    expect(uploads).toHaveLength(0);
  });

  it('returns empty-audio for a missing URL or zero-byte MP3, never a fake clip', async () => {
    const noUrl = await convertElevenLabsMp3ToVoiceNote({
      ...baseConvert().deps,
      mp3Url: '',
    });
    expect(noUrl.ok).toBe(false);
    if (!noUrl.ok) expect(noUrl.code).toBe(TTS_EMPTY_AUDIO_CODE);

    const { deps } = baseConvert({
      fetchImpl: mp3Fetch(Buffer.alloc(0)),
    });
    const empty = await convertElevenLabsMp3ToVoiceNote(deps);
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.code).toBe(TTS_EMPTY_AUDIO_CODE);
  });
});

describe('async synthesis', () => {
  it('returns the taskId for a queued generation', async () => {
    const { client } = fakeClient({
      synthesize: async () => ({ queued: true, taskId: 'task-42' }),
    });
    const result = await synthesizeElevenLabsVoiceAsync({
      config: CONFIG,
      text: 'hello async',
      voiceId: 'v1',
      engine: 'el',
      accountId: 'a1',
      client,
    } satisfies ElevenLabsTtsAsyncDeps);
    expect(result).toEqual({ ok: true, taskId: 'task-42' });
  });

  it('fails plainly when no taskId comes back', async () => {
    const { client } = fakeClient({ synthesize: async () => ({}) });
    const result = await synthesizeElevenLabsVoiceAsync({
      config: CONFIG,
      text: 'hello async',
      voiceId: 'v1',
      engine: 'el',
      accountId: 'a1',
      client,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe(TTS_PROVIDER_ERROR_CODE);
  });

  it('maps a timeout to the timeout code', async () => {
    const { client } = fakeClient({
      synthesize: async () => {
        throw new ElevenLabsError({
          status: 0,
          code: 'elevenlabs_timeout',
          message: 'timed out',
          retryable: false,
        });
      },
    });
    const result = await synthesizeElevenLabsVoiceAsync({
      config: CONFIG,
      text: 'hello async',
      voiceId: 'v1',
      engine: 'el',
      accountId: 'a1',
      client,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe(TTS_PROVIDER_TIMEOUT_CODE);
  });
});

describe('waitForElevenLabsTts', () => {
  /** Deterministic clock: sleep advances virtual time, no real waiting. */
  function clockedClient(statuses: ('processing' | 'completed' | 'failed')[]): {
    client: ElevenLabsClient;
    clock: { now: number };
  } {
    const clock = { now: 0 };
    let i = 0;
    const client = {
      pollTtsResult: vi.fn(async () => {
        const status = statuses[Math.min(i, statuses.length - 1)];
        i += 1;
        return status === 'completed'
          ? {
              status,
              audioUrl: 'https://cdn.example/done.mp3',
              creditsLeft: 42,
            }
          : status === 'failed'
            ? { status, error: 'engine exploded' }
            : { status };
      }),
    } as unknown as ElevenLabsClient;
    return { client, clock };
  }

  it('returns completed with the audio url', async () => {
    const { client, clock } = clockedClient(['processing', 'completed']);
    const result = await waitForElevenLabsTts(client, 't1', {
      deadlineMs: 60_000,
      pollIntervalMs: 2500,
      now: () => clock.now,
      sleep: async (ms) => {
        clock.now += ms;
      },
    });
    expect(result).toEqual({
      status: 'completed',
      audioUrl: 'https://cdn.example/done.mp3',
      creditsLeft: 42,
    });
  });

  it('returns failed terminally with the upstream error', async () => {
    const { client, clock } = clockedClient(['processing', 'failed']);
    const result = await waitForElevenLabsTts(client, 't1', {
      deadlineMs: 60_000,
      pollIntervalMs: 2500,
      now: () => clock.now,
      sleep: async (ms) => {
        clock.now += ms;
      },
    });
    expect(result).toEqual({ status: 'failed', error: 'engine exploded' });
  });

  it('deadline expiry returns unknown, never failed — and a later poll can complete', async () => {
    const { client, clock } = clockedClient([
      'processing',
      'processing',
      'completed',
    ]);
    const first = await waitForElevenLabsTts(client, 't1', {
      deadlineMs: 100,
      pollIntervalMs: 100,
      now: () => clock.now,
      sleep: async (ms) => {
        clock.now += ms;
      },
    });
    expect(first).toEqual({ status: 'unknown' });
    // Resume: the same taskId, fresh budget — now the job is done.
    const resumed = await waitForElevenLabsTts(client, 't1', {
      deadlineMs: 60_000,
      pollIntervalMs: 10,
      now: () => clock.now,
      sleep: async (ms) => {
        clock.now += ms;
      },
    });
    expect(resumed.status).toBe('completed');
  });

  it('keeps polling through transient poll errors until the deadline', async () => {
    const clock = { now: 0 };
    let calls = 0;
    const client = {
      pollTtsResult: async () => {
        calls += 1;
        if (calls < 3) {
          throw new ElevenLabsError({
            status: 429,
            code: 'elevenlabs_rate_limited',
            message: 'slow down',
            retryable: true,
          });
        }
        return { status: 'completed' as const, audioUrl: 'https://x/d.mp3' };
      },
    } as unknown as ElevenLabsClient;
    const result = await waitForElevenLabsTts(client, 't1', {
      deadlineMs: 60_000,
      pollIntervalMs: 10,
      now: () => clock.now,
      sleep: async (ms) => {
        clock.now += ms;
      },
    });
    expect(result.status).toBe('completed');
    expect(calls).toBe(3);
  });
});
