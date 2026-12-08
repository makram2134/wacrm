import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rows: [] as { token: string; updated_at: string | null }[],
  error: null as { message: string } | null,
  throwAuth: false,
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock('@/lib/auth/account', () => {
  class FakeUnauthorizedError extends Error {
    readonly status = 401 as const;
    constructor() {
      super('unauthorized');
      this.name = 'UnauthorizedError';
    }
  }
  return {
    getCurrentAccount: async () => {
      if (h.throwAuth) throw new FakeUnauthorizedError();
      return {
        accountId: 'acc-1',
        userId: 'user-1',
        supabase: {
          from: (table: string) => {
            if (table !== 'device_tokens') {
              throw new Error(`unexpected table ${table}`);
            }
            return {
              select: () => ({
                eq: async () => ({ data: h.rows, error: h.error }),
              }),
            };
          },
        },
      };
    },
    toErrorResponse: (err: unknown) => ({
      body: { error: err instanceof Error ? err.message : 'error' },
      status:
        err instanceof Error && 'status' in err
          ? (err as { status: number }).status
          : 500,
    }),
    UnauthorizedError: FakeUnauthorizedError,
  };
});

import { GET } from './route';

describe('GET /api/push/status', () => {
  beforeEach(() => {
    h.rows = [];
    h.error = null;
    h.throwAuth = false;
  });

  it('reports not registered when the account has no devices', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      registered: false,
      count: 0,
      updatedAt: null,
    });
  });

  it('reports registered with the newest token timestamp', async () => {
    h.rows = [
      { token: 'tok-1', updated_at: '2026-12-08T10:00:00.000Z' },
      { token: 'tok-2', updated_at: '2026-12-08T12:00:00.000Z' },
    ];
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      registered: true,
      count: 2,
      updatedAt: '2026-12-08T12:00:00.000Z',
    });
  });

  it('returns 500 when the token lookup fails', async () => {
    h.error = { message: 'db down' };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await GET();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Could not check push status' });
    error.mockRestore();
  });

  it('returns 401 when the caller is not signed in', async () => {
    h.throwAuth = true;
    const res = await GET();
    expect(res.status).toBe(401);
  });
});
