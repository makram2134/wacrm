import { describe, expect, it } from 'vitest';
import { encrypt } from '@/lib/whatsapp/encryption';
import { ElevenLabsError } from '@/lib/elevenlabs/client';
import {
  buildChatMediaStorage,
  elevenLabsErrorResponse,
  elevenLabsFailureStatus,
  findElevenLabsTtsJob,
  findRecentProcessingJob,
  hashElevenLabsTtsInput,
  insertElevenLabsTtsJob,
  loadElevenLabsClient,
  parseStoredCreditsLeft,
  stringifyCreditsLeft,
  updateElevenLabsTtsJob,
} from './helpers';

interface FakeChain {
  select: (cols: string) => FakeChain;
  eq: (col: string, val: unknown) => FakeChain;
  gte: (col: string, val: string) => FakeChain;
  order: (col: string, opts?: unknown) => FakeChain;
  limit: (n: number) => FakeChain;
  maybeSingle: () => Promise<{ data: unknown; error: null }>;
  insert: (row: Record<string, unknown>) => Promise<{ error: null }>;
  update: (patch: Record<string, unknown>) => {
    eq: (col: string, val: unknown) => {
      eq: (col2: string, val2: unknown) => Promise<{ error: null }>;
    };
  };
}

function makeDb(jobs: Record<string, unknown>[], settingsRow: unknown = null) {
  const state: {
    eqs: [string, unknown][];
    gte: [string, string] | null;
  } = { eqs: [], gte: null };
  const chain: FakeChain = {
    select: () => chain,
    eq: (col: string, val: unknown) => {
      state.eqs.push([col, val]);
      return chain;
    },
    gte: (col: string, val: string) => {
      state.gte = [col, val];
      return chain;
    },
    order: () => chain,
    limit: () => chain,
    maybeSingle: () => {
      if (
        state.eqs.some(([c]) => c === 'account_id' && state.eqs.length > 0) &&
        settingsRow !== 'jobs'
      ) {
        // settings lookup: the caller asked for elevenlabs_settings
      }
      const rows = jobs.filter(
        (j) =>
          state.eqs.every(([c, v]) => j[c as string] === v) &&
          (!state.gte || String(j[state.gte[0]] ?? '') >= state.gte[1])
      );
      return Promise.resolve({ data: rows[0] ?? null, error: null });
    },
    insert: (row: Record<string, unknown>) => {
      jobs.push({ ...row, created_at: new Date().toISOString() });
      return Promise.resolve({ error: null });
    },
    update: (patch: Record<string, unknown>) => ({
      eq: (col: string, val: unknown) => {
        state.eqs.push([col, val]);
        return {
          eq: (col2: string, val2: unknown) => {
            state.eqs.push([col2, val2]);
            jobs.forEach((j) => {
              if (state.eqs.every(([c, v]) => j[c as string] === v)) {
                Object.assign(j, patch);
              }
            });
            return Promise.resolve({ error: null });
          },
        };
      },
    }),
  };
  return {
    from: (table: string) => {
      if (table === 'elevenlabs_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({ data: settingsRow, error: null }),
            }),
          }),
        };
      }
      state.eqs = [];
      state.gte = null;
      return chain;
    },
    storage: {
      from: () => ({
        upload: async () => ({ error: null }),
        getPublicUrl: (path: string) => ({
          data: {
            publicUrl: `https://example.supabase.co/storage/v1/object/public/chat-media/${path}`,
          },
        }),
      }),
    },
  };
}

const JOB = {
  account_id: 'acc-1',
  user_id: 'user-1',
  task_id: 'task-1',
  conversation_id: null,
  status: 'processing',
  audio_url: null,
  credits_left: null,
  input_chars: 11,
  input_hash: hashElevenLabsTtsInput('Hello there'),
  error: null,
  voice_id: 'el-voice-f',
  engine: 'el',
};

describe('elevenlabs_tts_jobs helpers', () => {
  it('inserts and finds a job by account + taskId', async () => {
    const jobs: Record<string, unknown>[] = [];
    const db = makeDb(jobs) as never;
    await insertElevenLabsTtsJob(db, JOB);
    const found = await findElevenLabsTtsJob(db, 'acc-1', 'task-1');
    expect(found?.task_id).toBe('task-1');
    expect(found?.status).toBe('processing');
  });

  it('never returns another account’s job', async () => {
    const jobs: Record<string, unknown>[] = [{ ...JOB }];
    const db = makeDb(jobs) as never;
    expect(await findElevenLabsTtsJob(db, 'acc-OTHER', 'task-1')).toBeNull();
  });

  it('findRecentProcessingJob matches an identical in-flight job', async () => {
    const jobs: Record<string, unknown>[] = [
      { ...JOB, created_at: new Date().toISOString() },
    ];
    const db = makeDb(jobs) as never;
    const found = await findRecentProcessingJob(db, {
      accountId: 'acc-1',
      userId: 'user-1',
      voiceId: 'el-voice-f',
      engine: 'el',
      inputHash: hashElevenLabsTtsInput('Hello there'),
    });
    expect(found?.task_id).toBe('task-1');
  });

  it('findRecentProcessingJob does NOT collide on same-length different text', async () => {
    // 'Hello there' and 'Goodbye now' are both 11 chars — the old
    // char-count match would have returned the wrong job.
    const otherHash = hashElevenLabsTtsInput('Goodbye now');
    expect(otherHash).not.toBe(JOB.input_hash);
    const jobs: Record<string, unknown>[] = [
      { ...JOB, created_at: new Date().toISOString() },
    ];
    const db = makeDb(jobs) as never;
    const found = await findRecentProcessingJob(db, {
      accountId: 'acc-1',
      userId: 'user-1',
      voiceId: 'el-voice-f',
      engine: 'el',
      inputHash: otherHash,
    });
    expect(found).toBeNull();
  });

  it('hashElevenLabsTtsInput is a deterministic SHA-256 hex of the exact text', () => {
    const hash = hashElevenLabsTtsInput('Hello there');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashElevenLabsTtsInput('Hello there')).toBe(hash);
    expect(hashElevenLabsTtsInput('Hello there!')).not.toBe(hash);
  });

  it('findRecentProcessingJob ignores completed, stale, and different-voice jobs', async () => {
    const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const jobs: Record<string, unknown>[] = [
      { ...JOB, task_id: 'task-done', status: 'completed' },
      { ...JOB, task_id: 'task-old', created_at: old },
      { ...JOB, task_id: 'task-other-voice', voice_id: 'el-voice-m' },
    ];
    const db = makeDb(jobs) as never;
    const found = await findRecentProcessingJob(db, {
      accountId: 'acc-1',
      userId: 'user-1',
      voiceId: 'el-voice-f',
      engine: 'el',
      inputHash: hashElevenLabsTtsInput('Hello there'),
    });
    expect(found).toBeNull();
  });

  it('updateElevenLabsTtsJob patches the row (scoped to account + task)', async () => {
    const jobs: Record<string, unknown>[] = [
      { ...JOB },
      { ...JOB, task_id: 'task-2' },
    ];
    const db = makeDb(jobs) as never;
    await updateElevenLabsTtsJob(db, {
      accountId: 'acc-1',
      taskId: 'task-1',
      patch: {
        status: 'completed',
        audio_url: 'https://example.com/a.mp3',
        credits_left: '8900',
      },
    });
    expect(jobs[0].status).toBe('completed');
    expect(jobs[0].audio_url).toBe('https://example.com/a.mp3');
    expect(jobs[1].status).toBe('processing');
  });

  it('updateElevenLabsTtsJob writes the specific error on failed', async () => {
    const jobs: Record<string, unknown>[] = [{ ...JOB }];
    const db = makeDb(jobs) as never;
    await updateElevenLabsTtsJob(db, {
      accountId: 'acc-1',
      taskId: 'task-1',
      patch: {
        status: 'failed',
        error: 'ElevenLabs audio could not be downloaded (HTTP 500).',
      },
    });
    expect(jobs[0].status).toBe('failed');
    expect(jobs[0].error).toBe(
      'ElevenLabs audio could not be downloaded (HTTP 500).'
    );
  });
});

describe('credits helpers', () => {
  it('stringifyCreditsLeft keeps the reported value, text-safe', () => {
    expect(stringifyCreditsLeft(8900)).toBe('8900');
    expect(stringifyCreditsLeft('unlimited')).toBe('unlimited');
    expect(stringifyCreditsLeft(null)).toBeNull();
    expect(stringifyCreditsLeft(undefined)).toBeNull();
    expect(stringifyCreditsLeft(Number.NaN)).toBeNull();
  });

  it('parseStoredCreditsLeft restores numbers, unlimited, and raw strings', () => {
    expect(parseStoredCreditsLeft('8900')).toBe(8900);
    expect(parseStoredCreditsLeft('unlimited')).toBe('unlimited');
    expect(parseStoredCreditsLeft('')).toBeNull();
    expect(parseStoredCreditsLeft(null)).toBeNull();
  });
});

describe('elevenLabsFailureStatus', () => {
  it('maps validation to 400, missing voice to 404, credits to 402, rest to 502/503', () => {
    expect(elevenLabsFailureStatus('elevenlabs_char_limit')).toBe(400);
    expect(elevenLabsFailureStatus('elevenlabs_latin_only')).toBe(400);
    expect(elevenLabsFailureStatus('elevenlabs_voice_not_found')).toBe(404);
    expect(elevenLabsFailureStatus('elevenlabs_credits_exhausted')).toBe(402);
    expect(elevenLabsFailureStatus('elevenlabs_not_configured')).toBe(503);
    expect(elevenLabsFailureStatus('tts_provider_error')).toBe(502);
  });
});

describe('elevenLabsErrorResponse', () => {
  it('keeps an upstream 429 as 429 and maps other upstream errors to 502', () => {
    const rate = elevenLabsErrorResponse(
      new ElevenLabsError({
        status: 429,
        code: 'elevenlabs_rate_limited',
        message: 'slow down',
        retryable: true,
      })
    );
    expect(rate.status).toBe(429);
    const auth = elevenLabsErrorResponse(
      new ElevenLabsError({
        status: 401,
        code: 'elevenlabs_unauthorized',
        message: 'bad key',
        retryable: false,
      })
    );
    expect(auth.status).toBe(502);
  });

  it('rethrows non-ElevenLabs errors for the route catch', () => {
    expect(() => elevenLabsErrorResponse(new Error('boom'))).toThrow('boom');
  });
});

describe('loadElevenLabsClient + buildChatMediaStorage', () => {
  it('builds a client from the encrypted settings row', async () => {
    const db = makeDb([], {
      api_key_encrypted: encrypt('el-real-key'),
      base_url: 'https://elevenlabsofficial.com',
      updated_at: '2026-12-09T00:00:00.000Z',
    }) as never;
    const ctx = await loadElevenLabsClient(db, 'acc-1');
    expect(ctx?.config.apiKey).toBe('el-real-key');
    expect(typeof ctx?.client.getMe).toBe('function');
  });

  it('returns null when no key is configured anywhere', async () => {
    const db = makeDb([], null) as never;
    expect(await loadElevenLabsClient(db, 'acc-1')).toBeNull();
  });

  it('builds chat-media storage with upload + public URL', async () => {
    const db = makeDb([]) as never;
    const storage = buildChatMediaStorage(db);
    const { error } = await storage.uploadOgg('acc-1/x.ogg', Buffer.alloc(8));
    expect(error).toBeNull();
    expect(storage.publicUrl('acc-1/x.ogg')).toContain('acc-1/x.ogg');
  });
});
