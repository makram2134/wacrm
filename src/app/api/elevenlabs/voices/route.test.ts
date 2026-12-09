import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  checkRateLimit: vi.fn(),
  listElevenLabsVoices: vi.fn(),
  setElevenLabsVoice: vi.fn(),
  deleteElevenLabsVoice: vi.fn(),
  loadElevenLabsClient: vi.fn(),
  listMyVoices: vi.fn(),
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

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: h.checkRateLimit,
  rateLimitResponse: () => ({
    body: { error: 'rate limited' },
    status: 429,
  }),
  RATE_LIMITS: { adminAction: { limit: 10, windowMs: 60_000 } },
}));

vi.mock('@/lib/i18n/translate', () => ({
  getT: () => (key: string) => key,
}));

vi.mock('@/lib/elevenlabs/voices', () => ({
  listElevenLabsVoices: h.listElevenLabsVoices,
  setElevenLabsVoice: h.setElevenLabsVoice,
  deleteElevenLabsVoice: h.deleteElevenLabsVoice,
  validateVoiceId: (value: unknown) =>
    typeof value === 'string' && value.trim() !== ''
      ? { ok: true, voiceId: value }
      : { ok: false, error: 'voice_id must be a non-empty string' },
  isElevenLabsEngine: (value: unknown) =>
    typeof value === 'string' &&
    ['el', 'elpro', 'hailuo', 'cartesia'].includes(value),
}));

vi.mock('../helpers', () => ({
  loadElevenLabsClient: h.loadElevenLabsClient,
  elevenLabsErrorResponse: (err: unknown) => ({
    body: {
      error: err instanceof Error ? err.message : 'error',
      code: 'elevenlabs_provider_error',
    },
    status: 502,
  }),
}));

import { DELETE, GET, POST } from './route';

const ROW = {
  id: 'row-1',
  account_id: 'acc-1',
  gender: 'female',
  voice_id: 'el-voice-f',
  engine: 'el',
  label: null,
  is_default: true,
  created_at: '2026-12-09T00:00:00.000Z',
  updated_at: '2026-12-09T00:00:00.000Z',
};

function request(
  url: string,
  init?: { method?: string; body?: unknown }
): Request {
  return new Request(url, {
    method: init?.method ?? 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

beforeEach(() => {
  h.requireRole.mockResolvedValue({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin',
    supabase: {},
  });
  h.checkRateLimit.mockReturnValue({ success: true });
  h.listElevenLabsVoices.mockResolvedValue([ROW]);
  h.setElevenLabsVoice.mockResolvedValue(ROW);
  h.deleteElevenLabsVoice.mockResolvedValue(undefined);
  h.loadElevenLabsClient.mockResolvedValue({
    config: { apiKey: 'el-key', baseUrl: 'https://elevenlabsofficial.com' },
    client: { listMyVoices: h.listMyVoices },
  });
  h.listMyVoices.mockResolvedValue({
    voices: [
      {
        voiceId: 'clone-1',
        name: 'My Clone',
        engine: 'el',
        preview: 'https://example.com/p.mp3',
        tags: [],
      },
    ],
  });
});

describe('GET /api/elevenlabs/voices', () => {
  it('lists the registry rows by default', async () => {
    const res = await GET(request('http://localhost/api/elevenlabs/voices'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ voices: [ROW] });
    expect(h.listMyVoices).not.toHaveBeenCalled();
  });

  it('returns upstream my-voices with ?type=my_all, voice_id byte-for-byte', async () => {
    const res = await GET(
      request('http://localhost/api/elevenlabs/voices?type=my_all')
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      voices: [
        {
          voice_id: 'clone-1',
          name: 'My Clone',
          engine: 'el',
          preview: 'https://example.com/p.mp3',
          tags: [],
        },
      ],
    });
  });

  it('returns 503 for ?type=my_all when no key is configured', async () => {
    h.loadElevenLabsClient.mockResolvedValue(null);
    const res = await GET(
      request('http://localhost/api/elevenlabs/voices?type=my_all')
    );
    expect(res.status).toBe(503);
    expect(h.listMyVoices).not.toHaveBeenCalled();
  });

  it('requires a session (401 without one)', async () => {
    h.requireRole.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), { status: 401 })
    );
    const res = await GET(request('http://localhost/api/elevenlabs/voices'));
    expect(res.status).toBe(401);
  });
});

describe('POST /api/elevenlabs/voices', () => {
  it('saves a registry voice and echoes the row', async () => {
    const res = await POST(
      request('http://localhost/api/elevenlabs/voices', {
        method: 'POST',
        body: {
          gender: 'female',
          voice_id: 'el-voice-f',
          engine: 'el',
          label: 'Main',
          make_default: true,
        },
      })
    );
    expect(res.status).toBe(201);
    expect(h.setElevenLabsVoice).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      {
        gender: 'female',
        voiceId: 'el-voice-f',
        engine: 'el',
        label: 'Main',
        makeDefault: true,
      }
    );
    expect(res.body).toEqual({ voice: ROW });
    expect(h.requireRole).toHaveBeenCalledWith('admin');
  });

  it('rejects an invalid gender', async () => {
    const res = await POST(
      request('http://localhost/api/elevenlabs/voices', {
        method: 'POST',
        body: { gender: 'other', voice_id: 'v', engine: 'el' },
      })
    );
    expect(res.status).toBe(400);
    expect(h.setElevenLabsVoice).not.toHaveBeenCalled();
  });

  it('rejects an invalid engine', async () => {
    const res = await POST(
      request('http://localhost/api/elevenlabs/voices', {
        method: 'POST',
        body: { gender: 'female', voice_id: 'v', engine: 'nope' },
      })
    );
    expect(res.status).toBe(400);
  });

  it('rejects an empty voice_id', async () => {
    const res = await POST(
      request('http://localhost/api/elevenlabs/voices', {
        method: 'POST',
        body: { gender: 'female', voice_id: '   ', engine: 'el' },
      })
    );
    expect(res.status).toBe(400);
  });

  it('rate-limits the admin action', async () => {
    h.checkRateLimit.mockReturnValueOnce({ success: false });
    const res = await POST(
      request('http://localhost/api/elevenlabs/voices', {
        method: 'POST',
        body: { gender: 'female', voice_id: 'v', engine: 'el' },
      })
    );
    expect(res.status).toBe(429);
    expect(h.setElevenLabsVoice).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/elevenlabs/voices', () => {
  it('deletes one registry row by id', async () => {
    const res = await DELETE(
      request('http://localhost/api/elevenlabs/voices?id=row-1', {
        method: 'DELETE',
      })
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(h.deleteElevenLabsVoice).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      'row-1'
    );
  });

  it('requires the id query param', async () => {
    const res = await DELETE(
      request('http://localhost/api/elevenlabs/voices', {
        method: 'DELETE',
      })
    );
    expect(res.status).toBe(400);
    expect(h.deleteElevenLabsVoice).not.toHaveBeenCalled();
  });
});
