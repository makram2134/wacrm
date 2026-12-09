import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  loadElevenLabsConfig: vi.fn(),
  createElevenLabsClient: vi.fn(),
  listLibraryVoices: vi.fn(),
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

vi.mock('@/lib/elevenlabs/client', () => ({
  createElevenLabsClient: h.createElevenLabsClient,
}));

import { GET } from './route';

const LIBRARY = {
  page: 1,
  pages: 4,
  total: 320,
  voices: [
    {
      voiceId: 'voice-abc',
      name: 'Aria',
      engine: 'el',
      previewUrl: 'https://example.com/preview.mp3',
      tags: ['female', 'calm'],
    },
  ],
};

beforeEach(() => {
  h.requireRole.mockResolvedValue({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'agent',
    supabase: {},
  });
  h.loadElevenLabsConfig.mockResolvedValue({
    apiKey: 'el-test-key',
    baseUrl: 'https://elevenlabsofficial.com',
  });
  h.createElevenLabsClient.mockReturnValue({
    listLibraryVoices: h.listLibraryVoices,
  });
  h.listLibraryVoices.mockResolvedValue(LIBRARY);
});

describe('GET /api/elevenlabs/library', () => {
  it('passes query params through and returns voice_id byte-for-byte', async () => {
    const res = await GET(
      new Request(
        'http://localhost/api/elevenlabs/library?q=aria&gender=female&per=20&page=2'
      )
    );
    expect(res.status).toBe(200);
    expect(h.listLibraryVoices).toHaveBeenCalledWith({
      q: 'aria',
      lang: undefined,
      gender: 'female',
      age: undefined,
      category: undefined,
      page: 2,
      per: 20,
    });
    expect(res.body).toEqual({
      page: 1,
      pages: 4,
      total: 320,
      voices: [
        {
          voice_id: 'voice-abc',
          name: 'Aria',
          engine: 'el',
          preview_url: 'https://example.com/preview.mp3',
          tags: ['female', 'calm'],
        },
      ],
    });
  });

  it('clamps per to 100', async () => {
    await GET(new Request('http://localhost/api/elevenlabs/library?per=500'));
    expect(h.listLibraryVoices).toHaveBeenCalledWith(
      expect.objectContaining({ per: 100 })
    );
  });

  it('returns 503 when no key is configured', async () => {
    h.loadElevenLabsConfig.mockResolvedValue(null);
    const res = await GET(
      new Request('http://localhost/api/elevenlabs/library')
    );
    expect(res.status).toBe(503);
    expect(h.listLibraryVoices).not.toHaveBeenCalled();
  });

  it('requires a session (401 without one)', async () => {
    h.requireRole.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), { status: 401 })
    );
    const res = await GET(
      new Request('http://localhost/api/elevenlabs/library')
    );
    expect(res.status).toBe(401);
  });
});
