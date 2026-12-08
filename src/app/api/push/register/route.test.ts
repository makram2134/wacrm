import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  throwAuth: false,
  upsertError: null as { message: string } | null,
  upserted: [] as Record<string, unknown>[],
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
              upsert: (row: Record<string, unknown>) => {
                h.upserted.push(row);
                return Promise.resolve({ error: h.upsertError });
              },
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

import { POST } from './route';

function postRequest(token: string): Request {
  return new Request('http://localhost/api/push/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
}

describe('POST /api/push/register', () => {
  beforeEach(() => {
    h.throwAuth = false;
    h.upsertError = null;
    h.upserted = [];
  });

  it('registers the token for the caller’s account', async () => {
    const res = await POST(postRequest('tok-1'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(h.upserted).toHaveLength(1);
    expect(h.upserted[0]).toMatchObject({
      account_id: 'acc-1',
      user_id: 'user-1',
      token: 'tok-1',
      platform: 'android',
    });
  });

  it('warns and returns 401 when the caller is not signed in', async () => {
    h.throwAuth = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await POST(postRequest('tok-1'));
    expect(res.status).toBe(401);
    expect(warn).toHaveBeenCalledWith(
      '[push/register] unauthenticated registration attempt'
    );
    expect(h.upserted).toHaveLength(0);
    warn.mockRestore();
  });

  it('returns 500 when the upsert fails', async () => {
    h.upsertError = { message: 'rls denied' };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await POST(postRequest('tok-1'));
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Could not register device' });
    error.mockRestore();
  });
});
