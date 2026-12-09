import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  waitForElevenLabsTts: vi.fn(),
  convertElevenLabsMp3ToVoiceNote: vi.fn(),
  buildChatMediaStorage: vi.fn(),
  findElevenLabsTtsJob: vi.fn(),
  updateElevenLabsTtsJob: vi.fn(),
  loadElevenLabsClient: vi.fn(),
  job: null as Record<string, unknown> | null,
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

vi.mock('@/lib/elevenlabs/tts', () => ({
  waitForElevenLabsTts: h.waitForElevenLabsTts,
  convertElevenLabsMp3ToVoiceNote: h.convertElevenLabsMp3ToVoiceNote,
}));

vi.mock('../../helpers', () => ({
  ELEVENLABS_TTS_POLL_BUDGET_MS: 25_000,
  buildChatMediaStorage: h.buildChatMediaStorage,
  findElevenLabsTtsJob: h.findElevenLabsTtsJob,
  loadElevenLabsClient: h.loadElevenLabsClient,
  parseStoredCreditsLeft: (value: string | null | undefined) => {
    if (value === null || value === undefined || value === '') return null;
    if (/^\d+$/.test(value)) return Number.parseInt(value, 10);
    if (/^unlimited$/i.test(value)) return 'unlimited';
    return value;
  },
  stringifyCreditsLeft: (value: unknown) => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(Math.floor(value));
    }
    return null;
  },
  updateElevenLabsTtsJob: h.updateElevenLabsTtsJob,
}));

import { GET } from './route';

const OGG_URL =
  'https://example.supabase.co/storage/v1/object/public/chat-media/account-acc-1/123-tts-voice.ogg';
const MP3_URL = 'https://elevenlabsofficial.com/audio/task-1.mp3';

function get(taskId: string) {
  return GET(new Request(`http://localhost/api/elevenlabs/tts/${taskId}`), {
    params: Promise.resolve({ taskId }),
  });
}

beforeEach(() => {
  h.requireRole.mockResolvedValue({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'agent',
    supabase: {},
  });
  h.job = {
    id: 'job-1',
    account_id: 'acc-1',
    user_id: 'user-1',
    task_id: 'task-1',
    conversation_id: null,
    status: 'processing',
    audio_url: null,
    credits_left: null,
    input_chars: 11,
    input_hash: 'hash-hello-there',
    error: null,
    voice_id: 'el-voice-f',
    engine: 'el',
  };
  h.findElevenLabsTtsJob.mockImplementation(async () => h.job);
  h.updateElevenLabsTtsJob.mockResolvedValue({ error: null });
  h.loadElevenLabsClient.mockResolvedValue({
    config: { apiKey: 'el-key', baseUrl: 'https://elevenlabsofficial.com' },
    client: {},
  });
  h.waitForElevenLabsTts.mockResolvedValue({
    status: 'completed',
    audioUrl: MP3_URL,
    creditsLeft: 8900,
  });
  // The MP3 -> Ogg/Opus conversion (fetch + decode + encode +
  // upload) is unit-tested in src/lib/elevenlabs/tts.test.ts;
  // here it is a stub returning a chat-media Ogg URL.
  h.convertElevenLabsMp3ToVoiceNote.mockResolvedValue({
    ok: true,
    audioUrl: OGG_URL,
    storagePath: 'account-acc-1/123-tts-voice.ogg',
  });
  h.buildChatMediaStorage.mockReturnValue({
    uploadOgg: vi.fn(),
    publicUrl: (p: string) => `https://example.supabase.co/${p}`,
  });
});

describe('GET /api/elevenlabs/tts/[taskId]', () => {
  it('returns 404 for an unknown taskId (and never reveals another account’s job)', async () => {
    h.findElevenLabsTtsJob.mockResolvedValue(null);
    const res = await get('task-nope');
    expect(res.status).toBe(404);
    expect(h.waitForElevenLabsTts).not.toHaveBeenCalled();
  });

  it('answers an already-completed row from storage without calling upstream', async () => {
    h.job = {
      ...h.job,
      status: 'completed',
      audio_url: OGG_URL,
      credits_left: '8900',
    };
    const res = await get('task-1');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'completed',
      audioUrl: OGG_URL,
      creditsLeft: 8900,
    });
    expect(h.waitForElevenLabsTts).not.toHaveBeenCalled();
    expect(h.convertElevenLabsMp3ToVoiceNote).not.toHaveBeenCalled();
  });

  it('on completed: converts the provider MP3 to a chat-media Ogg voice note, stores + returns the Ogg URL (never the MP3)', async () => {
    const res = await get('task-1');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'completed',
      audioUrl: OGG_URL,
      creditsLeft: 8900,
    });
    expect(JSON.stringify(res.body)).not.toContain('.mp3');
    expect(h.convertElevenLabsMp3ToVoiceNote).toHaveBeenCalledWith(
      expect.objectContaining({
        mp3Url: MP3_URL,
        accountId: 'acc-1',
      })
    );
    expect(h.buildChatMediaStorage).toHaveBeenCalled();
    expect(h.updateElevenLabsTtsJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        accountId: 'acc-1',
        taskId: 'task-1',
        patch: expect.objectContaining({
          status: 'completed',
          audio_url: OGG_URL,
          credits_left: '8900',
        }),
      })
    );
    // The stored URL is the converted Ogg URL, not the MP3.
    const patch = h.updateElevenLabsTtsJob.mock.calls[0][1].patch as Record<
      string,
      unknown
    >;
    expect(String(patch.audio_url)).not.toContain('.mp3');
  });

  it('on conversion failure: marks the job failed with the specific error, never stores the MP3 URL', async () => {
    h.convertElevenLabsMp3ToVoiceNote.mockResolvedValue({
      ok: false,
      code: 'tts_encode_failed',
      message: 'The ElevenLabs audio could not be decoded as a voice note.',
    });
    const res = await get('task-1');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'failed',
      error: 'The ElevenLabs audio could not be decoded as a voice note.',
    });
    expect(h.updateElevenLabsTtsJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        accountId: 'acc-1',
        taskId: 'task-1',
        patch: expect.objectContaining({
          status: 'failed',
          error: 'The ElevenLabs audio could not be decoded as a voice note.',
        }),
      })
    );
    const patch = h.updateElevenLabsTtsJob.mock.calls[0][1].patch as Record<
      string,
      unknown
    >;
    expect(patch).not.toHaveProperty('audio_url');
  });

  it('on completed with no provider audio: marks the job failed, never completes with a null URL', async () => {
    h.waitForElevenLabsTts.mockResolvedValue({
      status: 'completed',
      audioUrl: undefined,
      creditsLeft: 8900,
    });
    h.convertElevenLabsMp3ToVoiceNote.mockResolvedValue({
      ok: false,
      code: 'tts_empty_audio',
      message: 'ElevenLabs returned no audio for this text.',
    });
    const res = await get('task-1');
    expect(res.body).toEqual({
      status: 'failed',
      error: 'ElevenLabs returned no audio for this text.',
    });
  });

  it('on deadline: returns unknown, leaves the row processing (never falsely failed)', async () => {
    h.waitForElevenLabsTts.mockResolvedValue({ status: 'unknown' });
    const res = await get('task-1');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'unknown',
      message: 'Still processing — check again',
    });
    expect(h.updateElevenLabsTtsJob).not.toHaveBeenCalled();
  });

  it('resume-after-deadline: a re-poll of the same taskId completes', async () => {
    // First poll: still processing.
    h.waitForElevenLabsTts.mockResolvedValueOnce({ status: 'unknown' });
    const first = await get('task-1');
    expect(first.body).toMatchObject({ status: 'unknown' });
    // Second poll ("Check again"): completed.
    const second = await get('task-1');
    expect(second.body).toMatchObject({ status: 'completed' });
    expect(h.waitForElevenLabsTts).toHaveBeenCalledTimes(2);
  });

  it('on failed: updates the row with the specific error and returns it', async () => {
    h.waitForElevenLabsTts.mockResolvedValue({
      status: 'failed',
      error: 'ElevenLabs generation failed.',
    });
    const res = await get('task-1');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'failed',
      error: 'ElevenLabs generation failed.',
    });
    expect(h.updateElevenLabsTtsJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        patch: expect.objectContaining({
          status: 'failed',
          error: 'ElevenLabs generation failed.',
        }),
      })
    );
  });

  it('failed re-poll: returns the STORED specific error without calling upstream', async () => {
    h.job = {
      ...h.job,
      status: 'failed',
      error: 'ElevenLabs generation failed: quota exceeded.',
    };
    const res = await get('task-1');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'failed',
      error: 'ElevenLabs generation failed: quota exceeded.',
    });
    expect(h.waitForElevenLabsTts).not.toHaveBeenCalled();
    expect(h.updateElevenLabsTtsJob).not.toHaveBeenCalled();
  });

  it('failed re-poll without a stored error falls back to the generic message', async () => {
    h.job = { ...h.job, status: 'failed', error: null };
    const res = await get('task-1');
    expect(res.body).toEqual({
      status: 'failed',
      error: 'ElevenLabs generation failed.',
    });
    expect(h.waitForElevenLabsTts).not.toHaveBeenCalled();
  });

  it('requires a session (401 without one)', async () => {
    h.requireRole.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), { status: 401 })
    );
    const res = await get('task-1');
    expect(res.status).toBe(401);
  });
});
