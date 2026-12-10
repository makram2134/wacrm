import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  manageInboxSection: vi.fn(),
  createDeps: vi.fn(),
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
  requireRole: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'agent',
    supabase: { from: () => ({}) },
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 500,
  }),
  UnauthorizedError: class UnauthorizedError extends Error {},
}));

vi.mock('@/lib/ai/sections-manage', () => ({
  createSupabaseSectionManageDeps: (...args: unknown[]) =>
    h.createDeps(...args),
  manageInboxSection: (...args: unknown[]) => h.manageInboxSection(...args),
  isSectionManageTarget: (v: unknown) =>
    v === 'all' ||
    [
      'unread',
      'today',
      'last24h',
      'completed',
      'processing',
      'no-reply',
    ].includes(v as string),
  SECTION_MANAGE_DEFAULT_LIMIT: 10,
}));

import { POST } from './route';

type Res = { status: number; body: Record<string, unknown> };

const SUMMARY = {
  section: 'unread',
  total: 2,
  processed: 2,
  replied: 1,
  skipped: 1,
  truncated: false,
  results: [
    { conversationId: 'c1', contactName: 'Ayesha', outcome: 'replied' },
    {
      conversationId: 'c2',
      contactName: 'Bilal',
      outcome: 'skipped',
      reason: 'ai_off',
    },
  ],
};

function post(body: Record<string, unknown>) {
  return POST(
    new Request('http://t/api/ai/sections/manage', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  h.manageInboxSection.mockResolvedValue(SUMMARY);
  h.createDeps.mockReturnValue({ listChats: async () => [] });
});

describe('POST /api/ai/sections/manage', () => {
  it('passes the section + caller through to the service and returns its summary', async () => {
    const res = await post({ section: 'unread' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(SUMMARY);
    expect(h.manageInboxSection).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acc-1',
        configOwnerUserId: 'user-1',
        section: 'unread',
        limit: 10,
      }),
      expect.anything()
    );
  });

  it("accepts 'all' (master control) and clamps the limit to 20", async () => {
    const res = await post({ section: 'all', limit: 99 });
    expect(res.status).toBe(200);
    expect(h.manageInboxSection).toHaveBeenCalledWith(
      expect.objectContaining({ section: 'all', limit: 20 }),
      expect.anything()
    );
  });

  it('rejects an unknown section with 400 and never calls the service', async () => {
    const res = await post({ section: 'everything' });
    expect(res.status).toBe(400);
    expect(h.manageInboxSection).not.toHaveBeenCalled();
  });
});
