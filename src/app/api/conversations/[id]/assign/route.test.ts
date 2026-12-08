import { beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from './route';

const h = vi.hoisted(() => ({
  /** Caller role returned by the mocked requireRole. */
  role: 'admin' as string,
  /** Row returned by the conversations load (null = not found). */
  conversation: null as { id: string; assigned_agent_id: string | null } | null,
  /** Row returned by the profiles membership check (null = not a member). */
  member: null as { user_id: string } | null,
  /** Row returned by the update read-back (what the DB actually stored). */
  stored: null as { assigned_agent_id: string | null } | null,
  /** Last patch passed to .update(). */
  lastUpdate: null as Record<string, unknown> | null,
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
  requireRole: async () => {
    if (h.role === 'viewer') throw new Error('Insufficient role');
    return {
      accountId: 'acc-1',
      userId: 'me',
      role: h.role,
      supabase: {
        from: (table: string) => {
          const resolve = async () => {
            if (table === 'profiles') {
              return { data: h.member, error: null };
            }
            return { data: h.conversation, error: null };
          };
          const chain: Record<string, unknown> = {};
          chain.eq = () => chain;
          chain.select = () => chain;
          chain.maybeSingle = resolve;
          chain.single = async () => ({ data: h.stored, error: null });
          return {
            select: () => chain,
            update: (patch: Record<string, unknown>) => {
              h.lastUpdate = patch;
              return chain;
            },
          };
        },
      },
    };
  },
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 403,
  }),
}));

vi.mock('@/lib/i18n/translate', () => ({
  getT: () => (key: string) => key,
}));

function post(body: unknown, id = 'conv-1') {
  return POST(
    new Request('http://t/api/conversations/conv-1/assign', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );
}

beforeEach(() => {
  h.role = 'admin';
  h.conversation = { id: 'conv-1', assigned_agent_id: null };
  h.member = { user_id: 'teammate' };
  h.stored = { assigned_agent_id: 'teammate' };
  h.lastUpdate = null;
});

describe('POST /api/conversations/[id]/assign', () => {
  it('lets an admin assign a teammate and reports the stored assignee', async () => {
    const res = await post({ assigned_agent_id: 'teammate' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      conversation_id: 'conv-1',
      assigned_agent_id: 'teammate',
      rejected: false,
    });
    expect(h.lastUpdate).toEqual({ assigned_agent_id: 'teammate' });
  });

  it('lets an admin unassign', async () => {
    h.conversation = { id: 'conv-1', assigned_agent_id: 'teammate' };
    h.stored = { assigned_agent_id: null };
    const res = await post({ assigned_agent_id: null });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      assigned_agent_id: null,
      rejected: false,
    });
  });

  it('lets an agent claim a chat for themselves', async () => {
    h.role = 'agent';
    h.member = { user_id: 'me' };
    h.stored = { assigned_agent_id: 'me' };
    const res = await post({ assigned_agent_id: 'me' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      assigned_agent_id: 'me',
      rejected: false,
    });
  });

  it('forbids an agent assigning a teammate', async () => {
    h.role = 'agent';
    const res = await post({ assigned_agent_id: 'teammate' });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'assignConversation.notAllowed' });
    expect(h.lastUpdate).toBeNull();
  });

  it('forbids an agent releasing a teammate-owned chat', async () => {
    h.role = 'agent';
    h.conversation = { id: 'conv-1', assigned_agent_id: 'teammate' };
    const res = await post({ assigned_agent_id: null });
    expect(res.status).toBe(403);
    expect(h.lastUpdate).toBeNull();
  });

  it('lets an agent release their own chat', async () => {
    h.role = 'agent';
    h.conversation = { id: 'conv-1', assigned_agent_id: 'me' };
    h.stored = { assigned_agent_id: null };
    const res = await post({ assigned_agent_id: null });
    expect(res.status).toBe(200);
  });

  it('blocks viewers before any DB work', async () => {
    h.role = 'viewer';
    const res = await post({ assigned_agent_id: 'me' });
    expect(res.status).toBe(403);
    expect(h.lastUpdate).toBeNull();
  });

  it('404s when the conversation is not in the caller account', async () => {
    h.conversation = null;
    const res = await post({ assigned_agent_id: 'teammate' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: 'assignConversation.conversationNotFound',
    });
  });

  it('400s when the target is not a member of the account', async () => {
    h.member = null;
    const res = await post({ assigned_agent_id: 'teammate' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'assignConversation.assigneeNotMember' });
    expect(h.lastUpdate).toBeNull();
  });

  it('400s on a missing or mistyped assignee', async () => {
    expect((await post({})).status).toBe(400);
    expect((await post({ assigned_agent_id: 42 })).status).toBe(400);
    expect((await post({ assigned_agent_id: '  ' })).status).toBe(400);
  });

  it('reports rejected when the DB kept a different assignee', async () => {
    // The membership trigger kept nobody (target left mid-flight):
    // the stored value disagrees with the request.
    h.stored = { assigned_agent_id: null };
    const res = await post({ assigned_agent_id: 'teammate' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      conversation_id: 'conv-1',
      assigned_agent_id: null,
      rejected: true,
    });
  });
});
