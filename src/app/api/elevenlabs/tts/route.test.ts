import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  loadElevenLabsConfig: vi.fn(),
  listElevenLabsVoices: vi.fn(),
  synthesizeElevenLabsVoice: vi.fn(),
  synthesizeElevenLabsVoiceAsync: vi.fn(),
  loadElevenLabsClient: vi.fn(),
  findRecentProcessingJob: vi.fn(),
  insertElevenLabsTtsJob: vi.fn(),
  getMe: vi.fn(),
  registryVoices: [] as Record<string, unknown>[],
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: (err as { status?: number } | null)?.status ?? 500,
  }),
}));

vi.mock('@/lib/elevenlabs/config', () => ({
  loadElevenLabsConfig: h.loadElevenLabsConfig,
}));

vi.mock('@/lib/elevenlabs/tts', () => ({
  ELEVENLABS_NOT_CONFIGURED_CODE: 'elevenlabs_not_configured',
  synthesizeElevenLabsVoice: h.synthesizeElevenLabsVoice,
  synthesizeElevenLabsVoiceAsync: h.synthesizeElevenLabsVoiceAsync,
}));

vi.mock('@/lib/elevenlabs/voices', () => ({
  listElevenLabsVoices: h.listElevenLabsVoices,
  resolveRegistryVoiceId: (
    voices: { gender: string; voice_id: string; is_default: boolean }[],
    gender: string
  ) => {
    const forGender = voices.filter((v) => v.gender === gender);
    if (forGender.length === 0) return null;
    return (forGender.find((v) => v.is_default) ?? forGender[0]).voice_id;
  },
  validateVoiceId: (value: unknown) =>
    typeof value === 'string' && value.trim() !== ''
      ? { ok: true, voiceId: value }
      : { ok: false, error: 'voice_id must be a non-empty string' },
  isElevenLabsEngine: (value: unknown) =>
    typeof value === 'string' &&
    ['el', 'elpro', 'hailuo', 'cartesia'].includes(value),
}));

vi.mock('@/lib/experience/tts', () => ({
  resolveElevenLabsEngine: (
    voices: { voice_id: string; engine: string }[],
    voiceId: string
  ) => {
    const row = voices.find((v) => v.voice_id === voiceId);
    return row && ['el', 'elpro', 'hailuo', 'cartesia'].includes(row.engine)
      ? row.engine
      : 'el';
  },
}));

vi.mock('@/lib/elevenlabs/client', () => ({
  parseCreditsValue: (value: unknown) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return { kind: 'numeric', value: Math.floor(value) };
    }
    if (typeof value === 'string' && /^unlimited$/i.test(value.trim())) {
      return { kind: 'unlimited' };
    }
    return { kind: 'unknown' };
  },
}));

vi.mock('../helpers', () => ({
  buildChatMediaStorage: () => ({
    uploadOgg: vi.fn(),
    publicUrl: (p: string) => `https://example.supabase.co/${p}`,
  }),
  ELEVENLABS_TTS_DEDUP_WINDOW_MS: 300_000,
  elevenLabsFailureStatus: (code: string) => {
    switch (code) {
      case 'elevenlabs_char_limit':
      case 'elevenlabs_invalid_input':
      case 'elevenlabs_latin_only':
        return 400;
      case 'elevenlabs_voice_not_found':
        return 404;
      case 'elevenlabs_credits_exhausted':
        return 402;
      case 'elevenlabs_not_configured':
        return 503;
      default:
        return 502;
    }
  },
  findRecentProcessingJob: h.findRecentProcessingJob,
  hashElevenLabsTtsInput: (text: string) =>
    createHash('sha256').update(text).digest('hex'),
  insertElevenLabsTtsJob: h.insertElevenLabsTtsJob,
  loadElevenLabsClient: h.loadElevenLabsClient,
}));

import { POST } from './route';

const CONFIG = {
  apiKey: 'el-test-key',
  baseUrl: 'https://elevenlabsofficial.com',
};

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/elevenlabs/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  h.requireRole.mockResolvedValue({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'agent',
    supabase: {},
  });
  h.loadElevenLabsClient.mockResolvedValue({
    config: CONFIG,
    client: { getMe: h.getMe },
  });
  h.registryVoices = [
    {
      id: 'row-f',
      account_id: 'acc-1',
      gender: 'female',
      voice_id: 'el-voice-f',
      engine: 'el',
      label: null,
      is_default: true,
      created_at: '2026-12-09T00:00:00.000Z',
      updated_at: '2026-12-09T00:00:00.000Z',
    },
  ];
  h.listElevenLabsVoices.mockImplementation(async () => h.registryVoices);
  h.getMe.mockResolvedValue({ credits: 9000 });
  h.synthesizeElevenLabsVoice.mockResolvedValue({
    ok: true,
    audioUrl: 'https://example.supabase.co/chat-media/el.ogg',
    storagePath: 'acc-1/el.ogg',
  });
  h.synthesizeElevenLabsVoiceAsync.mockResolvedValue({
    ok: true,
    taskId: 'task-1',
  });
  h.findRecentProcessingJob.mockResolvedValue(null);
  h.insertElevenLabsTtsJob.mockResolvedValue({ error: null });
});

describe('POST /api/elevenlabs/tts — sync', () => {
  it('returns safe fields only (audioUrl, storagePath, creditsLeft — no key, no raw body)', async () => {
    const res = await post({ input: 'Hello there', voiceId: 'el-voice-f' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      audioUrl: 'https://example.supabase.co/chat-media/el.ogg',
      storagePath: 'acc-1/el.ogg',
      creditsLeft: 9000,
    });
    expect(JSON.stringify(res.body)).not.toContain('el-test-key');
    expect(h.synthesizeElevenLabsVoice).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Hello there',
        voiceId: 'el-voice-f',
        engine: 'el',
      })
    );
  });

  it('defaults to the registry female voice when no voiceId is given', async () => {
    await post({ input: 'Hello there' });
    expect(h.synthesizeElevenLabsVoice).toHaveBeenCalledWith(
      expect.objectContaining({ voiceId: 'el-voice-f' })
    );
  });

  it('maps a credits-exhausted failure to 402', async () => {
    h.synthesizeElevenLabsVoice.mockResolvedValue({
      ok: false,
      code: 'elevenlabs_credits_exhausted',
      message: 'Not enough ElevenLabs credits.',
    });
    const res = await post({ input: 'Hello', voiceId: 'el-voice-f' });
    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({
      code: 'elevenlabs_credits_exhausted',
    });
  });

  it('returns 503 when no key is configured', async () => {
    h.loadElevenLabsClient.mockResolvedValue(null);
    const res = await post({ input: 'Hello', voiceId: 'el-voice-f' });
    expect(res.status).toBe(503);
    expect(h.synthesizeElevenLabsVoice).not.toHaveBeenCalled();
  });

  it('returns 503 when no registry voice exists and none is given', async () => {
    h.registryVoices = [];
    const res = await post({ input: 'Hello' });
    expect(res.status).toBe(503);
    expect(h.synthesizeElevenLabsVoice).not.toHaveBeenCalled();
  });

  it('validates the body (empty text, bad engine, bad speed, bad conversationId)', async () => {
    expect((await post({ input: '   ' })).status).toBe(400);
    expect((await post({ input: 'Hi', engine: 'nope' })).status).toBe(400);
    expect((await post({ input: 'Hi', speed: 3 })).status).toBe(400);
    expect(
      (await post({ input: 'Hi', conversationId: 'not-a-uuid' })).status
    ).toBe(400);
    expect(h.synthesizeElevenLabsVoice).not.toHaveBeenCalled();
  });

  it('requires a session (401 without one)', async () => {
    h.requireRole.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), { status: 401 })
    );
    const res = await post({ input: 'Hello' });
    expect(res.status).toBe(401);
  });
});

describe('POST /api/elevenlabs/tts — async', () => {
  it('persists the job row BEFORE returning the taskId', async () => {
    const res = await post({
      input: 'Hello there',
      voiceId: 'el-voice-f',
      async: true,
      conversationId: '11111111-2222-3333-4444-555555555555',
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ taskId: 'task-1', status: 'processing' });
    expect(h.insertElevenLabsTtsJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        account_id: 'acc-1',
        user_id: 'user-1',
        task_id: 'task-1',
        conversation_id: '11111111-2222-3333-4444-555555555555',
        status: 'processing',
        voice_id: 'el-voice-f',
        engine: 'el',
        input_chars: 11,
        input_hash: createHash('sha256').update('Hello there').digest('hex'),
        error: null,
      })
    );
  });

  it('dedups on the exact text hash: same text reuses the job, same-length different text does not', async () => {
    // Same text → the dedup lookup gets the exact hash and the
    // existing taskId comes back with no second upstream call.
    h.findRecentProcessingJob.mockResolvedValue({
      task_id: 'task-existing',
      status: 'processing',
    });
    const same = await post({
      input: 'Hello there',
      voiceId: 'el-voice-f',
      async: true,
    });
    expect(same.body).toEqual({
      taskId: 'task-existing',
      status: 'processing',
    });
    expect(h.findRecentProcessingJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        inputHash: createHash('sha256').update('Hello there').digest('hex'),
      })
    );
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled();

    // Different text of the same length ('Goodbye now' is also 11
    // chars) hashes differently, so the lookup finds nothing and
    // a fresh generation is queued.
    h.findRecentProcessingJob.mockResolvedValue(null);
    const different = await post({
      input: 'Goodbye now',
      voiceId: 'el-voice-f',
      async: true,
    });
    expect(different.body).toEqual({ taskId: 'task-1', status: 'processing' });
    expect(h.findRecentProcessingJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        inputHash: createHash('sha256').update('Goodbye now').digest('hex'),
      })
    );
    expect(h.synthesizeElevenLabsVoiceAsync).toHaveBeenCalledTimes(1);
  });

  it('returns the existing taskId for a duplicate in-flight job (no second upstream call)', async () => {
    h.findRecentProcessingJob.mockResolvedValue({
      task_id: 'task-existing',
      status: 'processing',
    });
    const res = await post({
      input: 'Hello there',
      voiceId: 'el-voice-f',
      async: true,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      taskId: 'task-existing',
      status: 'processing',
    });
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled();
    expect(h.insertElevenLabsTtsJob).not.toHaveBeenCalled();
  });

  it('does not persist a row when the queue call fails', async () => {
    h.synthesizeElevenLabsVoiceAsync.mockResolvedValue({
      ok: false,
      code: 'elevenlabs_credits_exhausted',
      message: 'Not enough ElevenLabs credits.',
    });
    const res = await post({
      input: 'Hello',
      voiceId: 'el-voice-f',
      async: true,
    });
    expect(res.status).toBe(402);
    expect(h.insertElevenLabsTtsJob).not.toHaveBeenCalled();
  });
});
