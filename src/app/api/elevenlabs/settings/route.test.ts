import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  getCurrentAccount: vi.fn(),
  checkRateLimit: vi.fn(),
  encrypt: vi.fn(),
  settingsRow: null as Record<string, unknown> | null,
  lastPatch: null as Record<string, unknown> | null,
  lastInsert: null as Record<string, unknown> | null,
  deleted: false,
  maybeSingleError: null as { code?: string; message?: string } | null,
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
  getCurrentAccount: h.getCurrentAccount,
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

vi.mock('@/lib/whatsapp/encryption', () => ({
  encrypt: h.encrypt,
  decrypt: (value: string) => value,
}));

vi.mock('@/lib/i18n/translate', () => ({
  getT: () => (key: string) => key,
}));

vi.mock('@/lib/elevenlabs/config', () => ({
  ELEVENLABS_DEFAULT_BASE_URL: 'https://elevenlabsofficial.com',
  ELEVENLABS_ENV_API_KEY: 'ELEVENLABSOFFICIAL_API_KEY',
}));

import { DELETE, GET, POST } from './route';

function supabaseMock() {
  return {
    from: (table: string) => {
      if (table !== 'elevenlabs_settings') {
        throw new Error(`unexpected table ${table}`);
      }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () => {
              if (h.maybeSingleError) {
                return Promise.resolve({
                  data: null,
                  error: h.maybeSingleError,
                });
              }
              return Promise.resolve({
                data: h.settingsRow,
                error: null,
              });
            },
          }),
        }),
        update: (patch: Record<string, unknown>) => ({
          eq: () => {
            h.lastPatch = patch;
            if (h.settingsRow) {
              h.settingsRow = { ...h.settingsRow, ...patch };
            }
            return Promise.resolve({ error: null });
          },
        }),
        insert: (row: Record<string, unknown>) => {
          h.lastInsert = row;
          h.settingsRow = {
            ...row,
            updated_at: '2026-12-09T00:00:00.000Z',
          };
          return Promise.resolve({ error: null });
        },
        delete: () => ({
          eq: () => {
            h.deleted = true;
            h.settingsRow = null;
            return Promise.resolve({ error: null });
          },
        }),
      };
    },
  };
}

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
  const supabase = supabaseMock();
  h.requireRole.mockResolvedValue({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin',
    supabase,
  });
  h.getCurrentAccount.mockResolvedValue({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin',
    supabase,
  });
  h.checkRateLimit.mockReturnValue({ success: true });
  h.encrypt.mockImplementation((v: string) => `enc:${v}`);
  h.settingsRow = {
    account_id: 'acc-1',
    api_key_encrypted: 'enc:old-key',
    base_url: 'https://elevenlabsofficial.com',
    updated_at: '2026-12-08T00:00:00.000Z',
  };
  h.lastPatch = null;
  h.lastInsert = null;
  h.deleted = false;
  h.maybeSingleError = null;
});

describe('GET /api/elevenlabs/settings', () => {
  it('returns configured + base_url + updated_at, never the key', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      configured: true,
      env_configured: false,
      base_url: 'https://elevenlabsofficial.com',
      updated_at: '2026-12-08T00:00:00.000Z',
    });
    expect(JSON.stringify(res.body)).not.toContain('old-key');
  });

  it('reads as not configured when the table is missing (never a 500)', async () => {
    h.maybeSingleError = {
      code: 'PGRST205',
      message: 'Could not find the table',
    };
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      configured: false,
      base_url: 'https://elevenlabsofficial.com',
      updated_at: null,
    });
  });
});

describe('POST /api/elevenlabs/settings', () => {
  it('saves the key encrypted and returns only configured (never the key)', async () => {
    const res = await POST(
      request('http://localhost/api/elevenlabs/settings', {
        method: 'POST',
        body: {
          api_key: 'el-new-secret-key-123',
          base_url: 'https://elevenlabsofficial.com',
        },
      })
    );
    expect(res.status).toBe(200);
    expect(h.encrypt).toHaveBeenCalledWith('el-new-secret-key-123');
    expect(h.lastPatch).toMatchObject({
      api_key_encrypted: 'enc:el-new-secret-key-123',
    });
    expect(res.body).toMatchObject({ success: true, configured: true });
    expect(JSON.stringify(res.body)).not.toContain('el-new-secret-key-123');
    expect(h.requireRole).toHaveBeenCalledWith('admin');
  });

  it('accepts the camelCase body too', async () => {
    const res = await POST(
      request('http://localhost/api/elevenlabs/settings', {
        method: 'POST',
        body: {
          apiKey: 'el-camel-key-12345',
          baseUrl: 'https://elevenlabsofficial.com',
        },
      })
    );
    expect(res.status).toBe(200);
    expect(h.encrypt).toHaveBeenCalledWith('el-camel-key-12345');
    expect(res.body).toMatchObject({ configured: true });
  });

  it('a base_url-only save leaves the stored key untouched', async () => {
    const res = await POST(
      request('http://localhost/api/elevenlabs/settings', {
        method: 'POST',
        body: { base_url: 'https://elevenlabsofficial.com' },
      })
    );
    expect(res.status).toBe(200);
    expect(h.encrypt).not.toHaveBeenCalled();
    expect(h.lastPatch).not.toHaveProperty('api_key_encrypted');
    expect(h.lastPatch).toMatchObject({
      base_url: 'https://elevenlabsofficial.com',
    });
  });

  it('clear_key removes the stored key', async () => {
    const res = await POST(
      request('http://localhost/api/elevenlabs/settings', {
        method: 'POST',
        body: { clear_key: true },
      })
    );
    expect(res.status).toBe(200);
    expect(h.lastPatch).toMatchObject({ api_key_encrypted: null });
    expect(res.body).toMatchObject({ configured: false });
  });

  it('rejects a non-https base_url', async () => {
    const res = await POST(
      request('http://localhost/api/elevenlabs/settings', {
        method: 'POST',
        body: { base_url: 'http://evil.example.com' },
      })
    );
    expect(res.status).toBe(400);
    expect(h.encrypt).not.toHaveBeenCalled();
  });

  it('rejects a too-short key', async () => {
    const res = await POST(
      request('http://localhost/api/elevenlabs/settings', {
        method: 'POST',
        body: { api_key: 'short' },
      })
    );
    expect(res.status).toBe(400);
  });

  it('requires a session (401 without one)', async () => {
    h.requireRole.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), { status: 401 })
    );
    const res = await POST(
      request('http://localhost/api/elevenlabs/settings', {
        method: 'POST',
        body: { api_key: 'el-new-secret-key-123' },
      })
    );
    expect(res.status).toBe(401);
  });
});

describe('DELETE /api/elevenlabs/settings', () => {
  it('forgets the whole row', async () => {
    const res = await DELETE();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(h.deleted).toBe(true);
    expect(h.requireRole).toHaveBeenCalledWith('admin');
  });
});
