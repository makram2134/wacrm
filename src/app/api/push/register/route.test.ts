import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  throwAuth: false,
  upsertError: null as { message: string } | null,
  upserted: [] as Record<string, unknown>[],
  // Bearer-fallback fakes.
  bearerCreateCalls: 0,
  bearerUserId: 'bearer-user-1' as string | null,
  bearerAccountId: 'bearer-acc-1' as string | null,
  bearerUpserted: [] as Record<string, unknown>[],
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => {
    h.bearerCreateCalls += 1;
    return {
      auth: {
        getUser: async () =>
          h.bearerUserId
            ? { data: { user: { id: h.bearerUserId } }, error: null }
            : { data: { user: null }, error: { message: 'invalid token' } },
      },
      from: (table: string) => {
        if (table === 'profiles') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: h.bearerAccountId
                    ? { account_id: h.bearerAccountId }
                    : null,
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'device_tokens') {
          return {
            upsert: (row: Record<string, unknown>) => {
              h.bearerUpserted.push(row);
              return Promise.resolve({ error: null });
            },
          };
        }
        throw new Error(`unexpected table ${table}`);
      },
    };
  },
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

function postRequest(token: string, authorization?: string): Request {
  return new Request('http://localhost/api/push/register', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(authorization ? { Authorization: authorization } : {}),
    },
    body: JSON.stringify({ token }),
  });
}

describe('POST /api/push/register', () => {
  beforeEach(() => {
    h.throwAuth = false;
    h.upsertError = null;
    h.upserted = [];
    h.bearerCreateCalls = 0;
    h.bearerUserId = 'bearer-user-1';
    h.bearerAccountId = 'bearer-acc-1';
    h.bearerUpserted = [];
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:54321';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';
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

  it('registers via Bearer fallback when the cookie session is missing', async () => {
    h.throwAuth = true;
    const res = await POST(postRequest('tok-1', 'Bearer access-token-abc'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(h.upserted).toHaveLength(0);
    expect(h.bearerUpserted).toHaveLength(1);
    expect(h.bearerUpserted[0]).toMatchObject({
      account_id: 'bearer-acc-1',
      user_id: 'bearer-user-1',
      token: 'tok-1',
      platform: 'android',
    });
  });

  it('does not touch the Bearer path when the cookie session works', async () => {
    const res = await POST(postRequest('tok-1', 'Bearer access-token-abc'));
    expect(res.status).toBe(200);
    expect(h.bearerCreateCalls).toBe(0);
    expect(h.upserted).toHaveLength(1);
  });

  it('returns 401 when the Bearer token does not verify', async () => {
    h.throwAuth = true;
    h.bearerUserId = null;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await POST(postRequest('tok-1', 'Bearer bad-token'));
    expect(res.status).toBe(401);
    expect(h.bearerUpserted).toHaveLength(0);
    warn.mockRestore();
  });

  it('returns 401 when the Bearer user has no linked account', async () => {
    h.throwAuth = true;
    h.bearerAccountId = null;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await POST(postRequest('tok-1', 'Bearer access-token-abc'));
    expect(res.status).toBe(401);
    expect(h.bearerUpserted).toHaveLength(0);
    warn.mockRestore();
  });
});
