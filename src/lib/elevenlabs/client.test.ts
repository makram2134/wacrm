import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ELEVENLABS_DEFAULT_BASE_URL,
  ElevenLabsError,
  createElevenLabsClient,
  isEngineUnlocked,
  parseCreditsValue,
  type ElevenLabsConfig,
} from './client';

const FAKE_KEY = 'ELEVENLABS_API_KEY_PLACEHOLDER';

const CONFIG: ElevenLabsConfig = {
  apiKey: FAKE_KEY,
  baseUrl: ELEVENLABS_DEFAULT_BASE_URL,
};

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function meBody(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    plan: 'pro',
    username: 'test-user',
    credits: 1234,
    chars_per_generation: 5000,
    concurrent_jobs: 2,
    rate_limit_per_min: 60,
    poll_limit_per_min: 30,
    history_kept: 30,
    engines: [
      { engine: 'el', name: 'Eleven', unlocked: true },
      { engine: 'cartesia', name: 'Cartesia', unlocked: false },
    ],
    ...overrides,
  };
}

let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
});

/** Every console.warn string the client emitted during the test. */
function loggedText(): string {
  return warnSpy.mock.calls
    .flatMap((args: unknown[]) => args.map((a: unknown) => String(a)))
    .join('\n');
}

/** Await a promise that must reject with an ElevenLabsError. */
async function captureError(
  promise: Promise<unknown>
): Promise<ElevenLabsError> {
  try {
    await promise;
  } catch (e) {
    return e as ElevenLabsError;
  }
  throw new Error('expected the promise to reject');
}

describe('headers and key redaction', () => {
  it('sends Bearer + User-Agent + Accept, never logs the key', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return jsonResponse(meBody());
    });
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await client.getMe();
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://elevenlabsofficial.com/v1/me');
    const headers = seen[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(headers['User-Agent']).toBe('wacrm/1.0');
    expect(headers.Accept).toBe('application/json');
    expect(loggedText()).not.toContain(FAKE_KEY);
  });

  it('never leaks the key in error logs (401 and edge 403)', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: 'bad key' }, 401)
    );
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client.getMe()).rejects.toBeInstanceOf(ElevenLabsError);
    const edgeFetch = vi.fn(
      async () =>
        new Response('error code: 1010', {
          status: 403,
          headers: {
            'Content-Type': 'text/html',
            Server: 'cloudflare',
            'cf-ray': 'ray-abc123',
          },
        })
    );
    const edgeClient = createElevenLabsClient(CONFIG, {
      fetchImpl: edgeFetch as unknown as typeof fetch,
      sleep: async () => {},
      random: () => 0,
    });
    await expect(edgeClient.getMe()).rejects.toBeInstanceOf(ElevenLabsError);
    expect(loggedText()).not.toContain(FAKE_KEY);
    expect(loggedText()).toContain('ray-abc123');
  });
});

describe('getMe parsing and caching', () => {
  it('parses numeric credits and snake_case limits', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(meBody()));
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const me = await client.getMe();
    expect(me.plan).toBe('pro');
    expect(me.charsPerGeneration).toBe(5000);
    expect(parseCreditsValue(me.credits)).toEqual({
      kind: 'numeric',
      value: 1234,
    });
  });

  it('parses "unlimited" credits (lowercase and capitalized)', async () => {
    for (const credits of ['unlimited', 'Unlimited', 'UNLIMITED']) {
      const fetchImpl = vi.fn(async () => jsonResponse(meBody({ credits })));
      const client = createElevenLabsClient(CONFIG, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      const me = await client.getMe();
      expect(parseCreditsValue(me.credits)).toEqual({ kind: 'unlimited' });
    }
    expect(parseCreditsValue('1234')).toEqual({ kind: 'numeric', value: 1234 });
    expect(parseCreditsValue(null)).toEqual({ kind: 'unknown' });
    expect(parseCreditsValue(undefined)).toEqual({ kind: 'unknown' });
    expect(parseCreditsValue('not-a-number')).toEqual({ kind: 'unknown' });
  });

  it('reports locked vs unlocked engines from the server, never hardcoded', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(meBody()));
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const me = await client.getMe();
    expect(isEngineUnlocked(me.engines, 'el')).toBe(true);
    expect(isEngineUnlocked(me.engines, 'cartesia')).toBe(false);
    expect(isEngineUnlocked(me.engines, 'no-such-engine')).toBe(false);
    expect(isEngineUnlocked(undefined, 'el')).toBe(false);
  });

  it('caches getMe for 60 s and refetches after the TTL', async () => {
    let clock = 1_000_000;
    const fetchImpl = vi.fn(async () => jsonResponse(meBody()));
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => clock,
    });
    await client.getMe();
    await client.getMe();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    clock += 59_000;
    await client.getMe();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    clock += 2_000;
    await client.getMe();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight getMe between concurrent callers', async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })
    );
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const p1 = client.getMe();
    const p2 = client.getMe();
    resolveFetch(jsonResponse(meBody()));
    await expect(p1).resolves.toMatchObject({ plan: 'pro' });
    await expect(p2).resolves.toMatchObject({ plan: 'pro' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('error mapping', () => {
  it.each([
    [400, 'elevenlabs_bad_request'],
    [401, 'elevenlabs_unauthorized'],
    [402, 'elevenlabs_credits_exhausted'],
    [404, 'elevenlabs_not_found'],
    [409, 'elevenlabs_conflict'],
    [413, 'elevenlabs_payload_too_large'],
  ])('maps HTTP %s to %s without retrying', async (status, code) => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: 'upstream says no' }, status)
    );
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const err = await captureError(client.getMe());
    expect(err).toBeInstanceOf(ElevenLabsError);
    expect(err.status).toBe(status);
    expect(err.code).toBe(code);
    expect(err.retryable).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('401 message is a safe config message, not the upstream detail', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: 'key xyz is invalid' }, 401)
    );
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const err = await captureError(client.getMe());
    expect(err.message).toMatch(/API key/i);
    expect(err.message).not.toContain('xyz');
  });

  it('403 with a JSON body is a plan/account restriction, not retried', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: 'Locked on this plan' }, 403)
    );
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const err = await captureError(client.getMe());
    expect(err.code).toBe('elevenlabs_forbidden');
    expect(err.retryable).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('403 with a non-JSON body is an edge block: cf-ray reported, retried at most twice', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response('error code: 1010', {
          status: 403,
          headers: {
            'Content-Type': 'text/html',
            Server: 'cloudflare',
            'cf-ray': 'ray-edge-9',
          },
        })
    );
    const sleep = vi.fn(async () => {});
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep,
      random: () => 0,
    });
    const err = await captureError(client.getMe());
    expect(err.code).toBe('elevenlabs_edge_unreachable');
    expect(err.cfRay).toBe('ray-edge-9');
    expect(err.retryable).toBe(true);
    expect(err.message).toMatch(/temporarily unreachable/);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(loggedText()).toContain('ray-edge-9');
    expect(loggedText()).toContain('1010');
  });

  it('edge block recovers when the edge clears mid-retry', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls < 3) {
        return new Response('error code: 1010', {
          status: 403,
          headers: { 'Content-Type': 'text/html', 'cf-ray': 'ray-x' },
        });
      }
      return jsonResponse(meBody());
    });
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      random: () => 0,
    });
    await expect(client.getMe()).resolves.toMatchObject({ plan: 'pro' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});

describe('retries', () => {
  it('429 honours Retry-After, then succeeds', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ error: 'slow down' }, 429, {
          'Retry-After': '0',
        });
      }
      return jsonResponse(meBody());
    });
    const sleep = vi.fn(async () => {});
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep,
      random: () => 0,
    });
    await expect(client.getMe()).resolves.toMatchObject({ plan: 'pro' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(0);
  });

  it('429 without Retry-After uses bounded exponential backoff with jitter', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls < 3) return jsonResponse({ error: 'slow down' }, 429);
      return jsonResponse(meBody());
    });
    const sleeps: number[] = [];
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
      random: () => 0,
    });
    await expect(client.getMe()).resolves.toMatchObject({ plan: 'pro' });
    expect(sleeps).toEqual([500, 1000]);
  });

  it('502 GET retries up to the cap, then throws', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: 'engine failed' }, 502)
    );
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      random: () => 0,
    });
    const err = await captureError(client.getMe());
    expect(err.code).toBe('elevenlabs_unavailable');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('503 POST is NOT retried (indeterminate: the job may have started)', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: 'engine unavailable' }, 503)
    );
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      random: () => 0,
    });
    const err = await captureError(
      client.synthesize({ input: 'hello', voiceId: 'v1', engine: 'el' })
    );
    expect(err.code).toBe('elevenlabs_unavailable');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('429 POST IS retried (determinate rejection: nothing was generated)', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ error: 'slow down' }, 429, {
          'Retry-After': '0',
        });
      }
      return jsonResponse({ task_id: 't1', direct_url: 'https://x/audio.mp3' });
    });
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      random: () => 0,
    });
    await expect(
      client.synthesize({ input: 'hello', voiceId: 'v1', engine: 'el' })
    ).resolves.toEqual({
      taskId: 't1',
      directUrl: 'https://x/audio.mp3',
      queued: undefined,
      creditsLeft: undefined,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('timeouts', () => {
  it('POST timeout is never retried and reports elevenlabs_timeout', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    });
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    });
    const err = await captureError(
      client.synthesize({ input: 'hello', voiceId: 'v1', engine: 'el' })
    );
    expect(err.code).toBe('elevenlabs_timeout');
    expect(err.retryable).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('GET timeout retries within the cap', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    });
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      random: () => 0,
    });
    const err = await captureError(client.getMe());
    expect(err.code).toBe('elevenlabs_timeout');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('aborts a hung fetch via the per-attempt timeout', async () => {
    const fetchImpl = vi.fn(
      (_url: string, init: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(
              new DOMException('The operation timed out.', 'TimeoutError')
            );
          });
        })
    );
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timeoutMs: 20,
      sleep: async () => {},
      random: () => 0,
    });
    const err = await captureError(client.getMe());
    expect(err.code).toBe('elevenlabs_timeout');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});

describe('request shapes', () => {
  it('synthesize sends voice_id byte-for-byte and advanced fields', async () => {
    const weirdId = 'el_voice-123.abc/def?x=1&y=2';
    let capturedBody = '';
    const fetchImpl = vi.fn(async (_url: string, init: { body?: string }) => {
      capturedBody = init.body ?? '';
      return jsonResponse({ task_id: 't1', direct_url: 'https://x/a.mp3' });
    });
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await client.synthesize({
      input: 'hello',
      voiceId: weirdId,
      engine: 'elpro',
      speed: 1.1,
      advanced: { stability: 0.5, similarity: 0.8, style: 0.2, model: 'pro-1' },
    });
    const body = JSON.parse(capturedBody) as Record<string, unknown>;
    expect(body.voice_id).toBe(weirdId);
    expect(body.input).toBe('hello');
    expect(body.engine).toBe('elpro');
    expect(body.speed).toBe(1.1);
    expect(body.advanced).toBe(1);
    expect(body.stability).toBe(0.5);
    expect(body.similarity).toBe(0.8);
    expect(body.style).toBe(0.2);
    expect(body.model).toBe('pro-1');
  });

  it('pollTtsResult maps unknown statuses to processing', async () => {
    let capturedUrl = '';
    const fetchImpl = vi.fn(async (url: string) => {
      capturedUrl = url;
      return jsonResponse({ status: 'queued', audio_url: null });
    });
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const result = await client.pollTtsResult('task-9');
    expect(result.status).toBe('processing');
    expect(capturedUrl).toContain('/v1/tts/result/task-9');
  });

  it('listLibraryVoices passes filters as query params', async () => {
    let capturedUrl = '';
    const fetchImpl = vi.fn(async (url: string) => {
      capturedUrl = url;
      return jsonResponse({
        page: 1,
        pages: 2,
        total: 3,
        voices: [
          {
            voice_id: 'v1',
            name: 'Ada',
            tags: ['warm'],
            preview_url: 'https://x/p.mp3',
            engine: 'el',
          },
        ],
      });
    });
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const result = await client.listLibraryVoices({
      q: 'ada',
      lang: 'en',
      per: 10,
    });
    expect(capturedUrl).toContain('/v1/library?');
    expect(capturedUrl).toContain('q=ada');
    expect(capturedUrl).toContain('lang=en');
    expect(capturedUrl).toContain('per=10');
    expect(result.total).toBe(3);
    expect(result.voices[0].voiceId).toBe('v1');
  });

  it('listMyVoices calls /v1/voices?type=my_all', async () => {
    let capturedUrl = '';
    const fetchImpl = vi.fn(async (url: string) => {
      capturedUrl = url;
      return jsonResponse({
        voices: [{ voice_id: 'mine-1', name: 'Mine', engine: 'el' }],
      });
    });
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const result = await client.listMyVoices();
    expect(capturedUrl).toBe(
      'https://elevenlabsofficial.com/v1/voices?type=my_all'
    );
    expect(result.voices[0].voiceId).toBe('mine-1');
  });

  it('uploadSample sends multipart form data without a JSON content-type', async () => {
    let captured: RequestInit | undefined;
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      captured = init;
      return jsonResponse({ r2_url: 'https://r2.example/sample.ogg' });
    });
    const client = createElevenLabsClient(CONFIG, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const result = await client.uploadSample(
      new Blob(['fake-audio'], { type: 'audio/ogg' }),
      'sample.ogg'
    );
    expect(result.r2Url).toBe('https://r2.example/sample.ogg');
    expect(captured?.body).toBeInstanceOf(FormData);
    expect((captured?.body as FormData).get('file')).toBeInstanceOf(Blob);
    const headers = captured?.headers as Record<string, string>;
    expect(headers['Content-Type']).toBeUndefined();
    expect(headers.Authorization).toBe(`Bearer ${FAKE_KEY}`);
  });
});
