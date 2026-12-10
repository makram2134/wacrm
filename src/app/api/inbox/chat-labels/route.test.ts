import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  results: [] as Array<{ data: unknown; error: unknown }>,
  calls: [] as Array<{ method: string; args: unknown[] }>,
}));

function makeChain() {
  const chain: Record<string, (...args: unknown[]) => unknown> = {};
  const record =
    (method: string) =>
    (...args: unknown[]) => {
      h.calls.push({ method, args });
      return chain;
    };
  for (const m of ['select', 'eq', 'in', 'order', 'limit']) {
    chain[m] = record(m);
  }
  (chain as unknown as Record<string, unknown>).then = (
    resolve: (v: unknown) => void
  ) => {
    const next = h.results.shift() ?? { data: [], error: null };
    resolve(next);
  };
  return chain;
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
    role: 'agent',
    supabase: { from: () => makeChain() },
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 500,
  }),
  UnauthorizedError: class UnauthorizedError extends Error {},
}));

import { GET } from './route';

type Res = { status: number; body: Record<string, unknown> };

const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const HOUR = 60 * 60 * 1000;

beforeEach(() => {
  h.results = [];
  h.calls = [];
});

describe('GET /api/inbox/chat-labels', () => {
  it('derives VERIFIED + completed for a delivered order, PENDING + no-reply for a fresh unreplied chat, NEW CUSTOMER for a fresh answered chat', async () => {
    h.results = [
      {
        data: [
          {
            id: 'c1',
            created_at: iso(NOW - 30 * 24 * HOUR),
            status: 'open',
            unread_count: 2,
            last_message_at: iso(NOW - HOUR),
            last_inbound_at: iso(NOW - HOUR),
            last_reply_at: iso(NOW - 2 * HOUR),
            contact: { created_at: iso(NOW - 30 * 24 * HOUR) },
          },
          {
            id: 'c2',
            created_at: iso(NOW - HOUR),
            status: 'open',
            unread_count: 1,
            last_message_at: iso(NOW - HOUR),
            last_inbound_at: iso(NOW - HOUR),
            last_reply_at: null,
            contact: { created_at: iso(NOW - HOUR) },
          },
          {
            id: 'c3',
            created_at: iso(NOW - HOUR),
            status: 'open',
            unread_count: 0,
            last_message_at: iso(NOW - HOUR),
            last_inbound_at: iso(NOW - HOUR),
            last_reply_at: iso(NOW - 30 * 60 * 1000),
            contact: { created_at: iso(NOW - HOUR) },
          },
        ],
        error: null,
      },
      {
        data: [
          { conversation_id: 'c1', status: 'delivered', needs_review: false },
        ],
        error: null,
      },
      { data: [], error: null },
    ];
    const res = (await GET(
      new Request('http://t/api/inbox/chat-labels?ids=c1,c2,c3')
    )) as unknown as Res;
    expect(res.status).toBe(200);
    const labels = res.body.labels as Record<string, unknown>;
    const sections = res.body.sections as Record<string, string[]>;
    expect(labels.c1).toBe('verified');
    // Awaiting our reply outranks NEW CUSTOMER: c2 is new AND waiting.
    expect(labels.c2).toBe('pending');
    expect(labels.c3).toBe('new_customer');
    expect(sections.c1).toContain('completed');
    expect(sections.c1).toContain('unread');
    expect(sections.c2).toContain('no-reply');
    expect(sections.c2).not.toContain('completed');
    expect(sections.c3).not.toContain('no-reply');
    // Orders are scoped to the account, like the history route.
    expect(h.calls).toContainEqual({
      method: 'eq',
      args: ['account_id', 'acc-1'],
    });
  });

  it('returns empty maps with no ids, and degrades to no labels when orders fail', async () => {
    const empty = (await GET(
      new Request('http://t/api/inbox/chat-labels')
    )) as unknown as Res;
    expect(empty.body).toEqual({ labels: {}, sections: {} });

    h.results = [
      {
        data: [
          {
            id: 'c1',
            created_at: iso(NOW - 30 * 24 * HOUR),
            status: 'open',
            unread_count: 0,
            last_message_at: iso(NOW - HOUR),
            last_inbound_at: iso(NOW - HOUR),
            last_reply_at: iso(NOW - 30 * 60 * 1000),
            contact: { created_at: iso(NOW - 30 * 24 * HOUR) },
          },
        ],
        error: null,
      },
      { data: null, error: { message: 'relation does not exist' } },
      { data: null, error: { message: 'relation does not exist' } },
    ];
    const res = (await GET(
      new Request('http://t/api/inbox/chat-labels?ids=c1')
    )) as unknown as Res;
    expect(res.status).toBe(200);
    expect((res.body.labels as Record<string, unknown>).c1).toBeNull();
  });
});
