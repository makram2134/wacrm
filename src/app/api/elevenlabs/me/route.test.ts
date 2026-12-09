import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  loadElevenLabsConfig: vi.fn(),
  createElevenLabsClient: vi.fn(),
  getMe: vi.fn(),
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
  parseCreditsValue: (value: unknown) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return { kind: 'numeric', value: Math.floor(value) };
    }
    if (typeof value === 'string' && /^unlimited$/i.test(value.trim())) {
      return { kind: 'unlimited' };
    }
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
      return { kind: 'numeric', value: Number.parseInt(value.trim(), 10) };
    }
    return { kind: 'unknown' };
  },
}));

import { GET } from './route';

const ME = {
  plan: 'pro',
  credits: 12500,
  charsPerGeneration: 5000,
  concurrentJobs: 3,
  rateLimitPerMin: 60,
  pollLimitPerMin: 30,
  historyKept: 90,
  engines: [
    { engine: 'el', name: 'Eleven', unlocked: true },
    { engine: 'cartesia', name: 'Cartesia', unlocked: false },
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
  h.createElevenLabsClient.mockReturnValue({ getMe: h.getMe });
  h.getMe.mockResolvedValue(ME);
});

describe('GET /api/elevenlabs/me', () => {
  it('returns { configured: false } when no key is configured (never a 500)', async () => {
    h.loadElevenLabsConfig.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ configured: false });
    expect(h.getMe).not.toHaveBeenCalled();
  });

  it('returns the cached /v1/me mapped to camelCase, credits raw', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      configured: true,
      plan: 'pro',
      credits: 12500,
      creditsLeft: 12500,
      charsPerGeneration: 5000,
      concurrentJobs: 3,
      rateLimitPerMin: 60,
      pollLimitPerMin: 30,
      historyKept: 90,
      engines: [
        { engine: 'el', name: 'Eleven', unlocked: true },
        { engine: 'cartesia', name: 'Cartesia', unlocked: false },
      ],
    });
  });

  it('keeps an "unlimited" credits value raw and reports creditsLeft null', async () => {
    h.getMe.mockResolvedValue({ ...ME, credits: 'unlimited' });
    const res = await GET();
    expect(res.body).toMatchObject({
      credits: 'unlimited',
      creditsLeft: null,
    });
  });

  it('requires a session (401 without one)', async () => {
    h.requireRole.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), { status: 401 })
    );
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it('never returns the key', async () => {
    const res = await GET();
    expect(JSON.stringify(res.body)).not.toContain('el-test-key');
  });
});
