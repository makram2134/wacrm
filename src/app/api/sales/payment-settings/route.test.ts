import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  error: null as { message: string; code?: string } | null,
  upserted: [] as Record<string, unknown>[],
  upsertError: null as { message: string; code?: string } | null,
}));

function chain() {
  const c: Record<string, (...args: unknown[]) => unknown> = {
    select: () => c,
    eq: () => c,
    upsert: (...args: unknown[]) => {
      h.upserted.push(args[0] as Record<string, unknown>);
      return c;
    },
    single: () =>
      Promise.resolve({
        data: h.upserted[h.upserted.length - 1] ?? null,
        error: h.upsertError,
      }),
    maybeSingle: () => Promise.resolve({ data: h.row, error: h.error }),
  };
  return c;
}

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin',
    supabase: { from: () => chain() },
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 500,
  }),
}));

import { GET, PUT } from './route';

function putRequest(body: unknown) {
  return { json: async () => body } as unknown as Request;
}

describe('GET /api/sales/payment-settings', () => {
  beforeEach(() => {
    h.row = null;
    h.error = null;
    h.upserted = [];
    h.upsertError = null;
  });

  it('returns the stored settings', async () => {
    h.row = {
      account_id: 'acc-1',
      jazzcash_number: '+923001234567',
      easypaisa_number: null,
      jazzcash_link: null,
      easypaisa_link: null,
      updated_at: '2026-12-08T00:00:00Z',
    };
    const res = await GET();
    expect(res.status).toBe(200);
    const body = (
      res as unknown as { body: { settings: Record<string, unknown> } }
    ).body;
    expect(body.settings.jazzcash_number).toBe('+923001234567');
  });

  it('returns all-null defaults when no row exists', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const body = (
      res as unknown as { body: { settings: Record<string, unknown> } }
    ).body;
    expect(body.settings).toMatchObject({
      account_id: 'acc-1',
      jazzcash_number: null,
      easypaisa_number: null,
      jazzcash_link: null,
      easypaisa_link: null,
    });
  });

  it('never 500s when the table is missing', async () => {
    h.error = { message: 'relation does not exist', code: '42P01' };
    const res = await GET();
    expect(res.status).toBe(200);
  });
});

describe('PUT /api/sales/payment-settings', () => {
  beforeEach(() => {
    h.row = null;
    h.error = null;
    h.upserted = [];
    h.upsertError = null;
  });

  it('validates, normalizes and upserts a partial body', async () => {
    const res = await PUT(putRequest({ jazzcash_number: '+92 300-123 4567' }));
    expect(res.status).toBe(200);
    expect(h.upserted).toHaveLength(1);
    expect(h.upserted[0]).toMatchObject({
      account_id: 'acc-1',
      jazzcash_number: '+923001234567',
      easypaisa_number: null,
    });
    const body = (
      res as unknown as { body: { settings: Record<string, unknown> } }
    ).body;
    expect(body.settings.jazzcash_number).toBe('+923001234567');
  });

  it('rejects a non-http link with a 400 and writes nothing', async () => {
    const res = await PUT(putRequest({ jazzcash_link: 'javascript:alert(1)' }));
    expect(res.status).toBe(400);
    expect(h.upserted).toHaveLength(0);
    const body = (res as unknown as { body: { error: string } }).body;
    expect(body.error).toContain('must start with http://');
  });

  it('rejects a non-object body', async () => {
    const res = await PUT(putRequest(null));
    expect(res.status).toBe(400);
    expect(h.upserted).toHaveLength(0);
  });

  it('maps a missing table to a 500', async () => {
    h.upsertError = { message: 'relation does not exist', code: '42P01' };
    const res = await PUT(putRequest({ jazzcash_number: '03001234567' }));
    expect(res.status).toBe(500);
    const body = (res as unknown as { body: { error: string } }).body;
    expect(body.error).toBe('payment settings are not available yet');
  });
});
