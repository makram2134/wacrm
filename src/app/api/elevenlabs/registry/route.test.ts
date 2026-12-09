import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  listElevenLabsVoices: vi.fn(),
  setElevenLabsVoice: vi.fn(),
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

vi.mock('@/lib/elevenlabs/voices', () => ({
  listElevenLabsVoices: h.listElevenLabsVoices,
  setElevenLabsVoice: h.setElevenLabsVoice,
  validateVoiceId: (value: unknown) =>
    typeof value === 'string' && value.trim() !== ''
      ? { ok: true, voiceId: value }
      : { ok: false, error: 'voice_id must be a non-empty string' },
  isElevenLabsEngine: (value: unknown) =>
    typeof value === 'string' &&
    ['el', 'elpro', 'hailuo', 'cartesia'].includes(value),
}));

import { GET, POST } from './route';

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

beforeEach(() => {
  h.requireRole.mockResolvedValue({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'owner',
    supabase: {},
  });
  h.listElevenLabsVoices.mockResolvedValue([ROW]);
  h.setElevenLabsVoice.mockResolvedValue(ROW);
});

describe('GET /api/elevenlabs/registry', () => {
  it('lists the registry voices (owner only)', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ voices: [ROW] });
    expect(h.requireRole).toHaveBeenCalledWith('owner');
  });

  it('requires a session (401 without one)', async () => {
    h.requireRole.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), { status: 401 })
    );
    const res = await GET();
    expect(res.status).toBe(401);
  });
});

describe('POST /api/elevenlabs/registry', () => {
  function post(body: unknown): Promise<{
    body: unknown;
    status: number;
  }> {
    return POST(
      new Request('http://localhost/api/elevenlabs/registry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    );
  }

  it('saves a registry voice (camelCase body)', async () => {
    const res = await post({
      gender: 'female',
      voiceId: 'el-voice-f',
      engine: 'el',
      label: 'Main',
      makeDefault: true,
    });
    expect(res.status).toBe(200);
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
    expect(h.requireRole).toHaveBeenCalledWith('owner');
  });

  it('rejects an invalid gender', async () => {
    const res = await post({
      gender: 'other',
      voiceId: 'v',
      engine: 'el',
    });
    expect(res.status).toBe(400);
    expect(h.setElevenLabsVoice).not.toHaveBeenCalled();
  });

  it('rejects an invalid engine', async () => {
    const res = await post({ gender: 'male', voiceId: 'v', engine: 'x' });
    expect(res.status).toBe(400);
  });

  it('rejects an empty voiceId', async () => {
    const res = await post({ gender: 'male', voiceId: '  ', engine: 'el' });
    expect(res.status).toBe(400);
  });
});
