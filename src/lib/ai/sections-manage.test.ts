import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createSupabaseSectionManageDeps,
  manageInboxSection,
  type SectionManageChat,
  type SectionManageDeps,
  type SectionManageFreshState,
} from './sections-manage';

const NOW = new Date('2026-12-10T09:00:00Z').getTime();
const iso = (ms: number) => new Date(ms).toISOString();
const HOUR = 60 * 60 * 1000;

function chat(overrides: Partial<SectionManageChat> = {}): SectionManageChat {
  return {
    id: 'c1',
    contactId: 'ct1',
    contactName: 'Ayesha',
    status: 'open',
    assignedAgentId: null,
    aiDisabled: false,
    aiOverride: true,
    supportMode: false,
    unreadCount: 2,
    lastMessageAt: iso(NOW - HOUR),
    lastInboundAt: iso(NOW - HOUR),
    lastReplyAt: iso(NOW - 2 * HOUR),
    createdAt: iso(NOW - 30 * 24 * HOUR),
    contactCreatedAt: iso(NOW - 30 * 24 * HOUR),
    replyCount: 3,
    orders: [],
    deals: [],
    latestInboundWamid: 'wamid.1',
    ...overrides,
  };
}

function fresh(
  overrides: Partial<SectionManageFreshState> = {}
): SectionManageFreshState {
  return {
    aiDisabled: false,
    assignedAgentId: null,
    aiOverride: true,
    lastInboundAt: iso(NOW - HOUR),
    lastReplyAt: iso(NOW - 2 * HOUR),
    replyCount: 3,
    ...overrides,
  };
}

interface Harness {
  chats: SectionManageChat[];
  /** Fresh states consumed in order (one per refreshChat call). */
  freshStates: SectionManageFreshState[];
  dispatch: ReturnType<typeof vi.fn>;
  deps: SectionManageDeps;
}

function harness(
  chats: SectionManageChat[],
  freshStates: SectionManageFreshState[]
): Harness {
  const dispatch = vi.fn(async () => {});
  let i = 0;
  const deps: SectionManageDeps = {
    listChats: async () => chats,
    refreshChat: async () => freshStates[Math.min(i++, freshStates.length - 1)],
    dispatch: dispatch as unknown as SectionManageDeps['dispatch'],
  };
  return { chats, freshStates, dispatch, deps };
}

const ARGS = {
  accountId: 'acct-1',
  configOwnerUserId: 'user-1',
  now: NOW,
};

describe('manageInboxSection', () => {
  it('replies to an unanswered unread chat via the existing dispatcher, verified by the reply counter', async () => {
    const h = harness(
      [chat()],
      [
        fresh(),
        fresh({ replyCount: 4, lastReplyAt: iso(NOW - 30 * 60 * 1000) }),
      ]
    );
    const summary = await manageInboxSection(
      { ...ARGS, section: 'unread' },
      h.deps
    );
    expect(summary.replied).toBe(1);
    expect(summary.results[0]).toMatchObject({
      conversationId: 'c1',
      outcome: 'replied',
    });
    // The ONLY sender is the existing dispatcher, called with the
    // latest inbound wamid — this module never sends directly.
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        conversationId: 'c1',
        contactId: 'ct1',
        configOwnerUserId: 'user-1',
        inboundMessageId: 'wamid.1',
      })
    );
  });

  it('verifies by last_reply_at when the counter did not move (pre-migration)', async () => {
    const h = harness(
      [chat()],
      [
        fresh(),
        fresh({ replyCount: 3, lastReplyAt: iso(NOW - 10 * 60 * 1000) }),
      ]
    );
    const summary = await manageInboxSection(
      { ...ARGS, section: 'unread' },
      h.deps
    );
    expect(summary.results[0].outcome).toBe('replied');
  });

  it('reports dispatch_no_reply when the dispatcher silently no-ops', async () => {
    const h = harness([chat()], [fresh(), fresh()]);
    const summary = await manageInboxSection(
      { ...ARGS, section: 'unread' },
      h.deps
    );
    expect(summary.results[0]).toMatchObject({
      outcome: 'skipped',
      reason: 'dispatch_no_reply',
    });
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('never overrides a per-chat AI-OFF toggle', async () => {
    const h = harness([chat()], [fresh({ aiDisabled: true })]);
    const summary = await manageInboxSection(
      { ...ARGS, section: 'unread' },
      h.deps
    );
    expect(summary.results[0]).toMatchObject({
      outcome: 'skipped',
      reason: 'ai_off',
    });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('skips a human-owned thread (unless pinned AI-ON or Support)', async () => {
    const owned = chat({ assignedAgentId: 'agent-9', aiOverride: false });
    const h = harness(
      [owned],
      [fresh({ assignedAgentId: 'agent-9', aiOverride: false })]
    );
    const summary = await manageInboxSection(
      { ...ARGS, section: 'unread' },
      h.deps
    );
    expect(summary.results[0]).toMatchObject({
      outcome: 'skipped',
      reason: 'assigned_to_human',
    });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('stops on a customer reply that landed mid-batch (fresh re-read)', async () => {
    // Listing snapshot says unanswered; the fresh re-read says our
    // reply is already the latest message.
    const h = harness(
      [chat()],
      [fresh({ lastReplyAt: iso(NOW - 5 * 60 * 1000) })]
    );
    const summary = await manageInboxSection(
      { ...ARGS, section: 'unread' },
      h.deps
    );
    expect(summary.results[0]).toMatchObject({
      outcome: 'skipped',
      reason: 'already_answered',
    });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('never sends a duplicate reply to an already-answered chat', async () => {
    const answered = chat({ lastReplyAt: iso(NOW - 30 * 60 * 1000) });
    const h = harness(
      [answered],
      [fresh({ lastReplyAt: iso(NOW - 30 * 60 * 1000) })]
    );
    const summary = await manageInboxSection(
      { ...ARGS, section: 'unread' },
      h.deps
    );
    expect(summary.results[0].reason).toBe('already_answered');
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('skips a chat whose last inbound is outside the 24h window', async () => {
    const old = chat({
      lastInboundAt: iso(NOW - 25 * HOUR),
      lastReplyAt: iso(NOW - 26 * HOUR),
    });
    const h = harness(
      [old],
      [
        fresh({
          lastInboundAt: iso(NOW - 25 * HOUR),
          lastReplyAt: iso(NOW - 26 * HOUR),
        }),
      ]
    );
    const summary = await manageInboxSection(
      { ...ARGS, section: 'unread' },
      h.deps
    );
    expect(summary.results[0]).toMatchObject({
      outcome: 'skipped',
      reason: 'window_closed',
    });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('skips a chat where we are waiting for the customer (processing follow-up has nothing to answer)', async () => {
    // Open order → processing section; our reply is latest, so the
    // customer has not written anything new to answer.
    const waiting = chat({
      orders: [{ status: 'order_placed' }],
      lastReplyAt: iso(NOW - 30 * 60 * 1000),
    });
    const h = harness(
      [waiting],
      [fresh({ lastReplyAt: iso(NOW - 30 * 60 * 1000) })]
    );
    const summary = await manageInboxSection(
      { ...ARGS, section: 'processing' },
      h.deps
    );
    expect(summary.total).toBe(1);
    expect(summary.results[0].reason).toBe('already_answered');
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('no-reply section picks up a chat we never replied to', async () => {
    const never = chat({ lastReplyAt: null, unreadCount: 1 });
    const h = harness(
      [never],
      [
        fresh({ lastReplyAt: null }),
        fresh({ replyCount: 4, lastReplyAt: iso(NOW - 5 * 60 * 1000) }),
      ]
    );
    const summary = await manageInboxSection(
      { ...ARGS, section: 'no-reply' },
      h.deps
    );
    expect(summary.total).toBe(1);
    expect(summary.results[0].outcome).toBe('replied');
  });

  it("'all' de-duplicates a chat that sits in several sections", async () => {
    const c = chat({ unreadCount: 1, lastReplyAt: null });
    const h = harness(
      [c],
      [
        fresh({ lastReplyAt: null }),
        fresh({ replyCount: 4, lastReplyAt: iso(NOW - 5 * 60 * 1000) }),
      ]
    );
    const summary = await manageInboxSection(
      { ...ARGS, section: 'all' },
      h.deps
    );
    expect(summary.total).toBe(1);
    expect(summary.processed).toBe(1);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('caps the batch and reports truncation', async () => {
    const many = Array.from({ length: 3 }, (_, i) => chat({ id: `c${i + 1}` }));
    const h = harness(many, [fresh(), fresh({ replyCount: 4 })]);
    const summary = await manageInboxSection(
      { ...ARGS, section: 'unread', limit: 1 },
      h.deps
    );
    expect(summary.total).toBe(3);
    expect(summary.processed).toBe(1);
    expect(summary.truncated).toBe(true);
  });

  it('a throwing dispatcher is reported per-chat and does not kill the batch', async () => {
    const dispatch = vi.fn(async () => {
      throw new Error('model down');
    });
    const deps: SectionManageDeps = {
      listChats: async () => [chat({ id: 'c1' }), chat({ id: 'c2' })],
      refreshChat: async () => fresh(),
      dispatch: dispatch as unknown as SectionManageDeps['dispatch'],
    };
    const summary = await manageInboxSection(
      { ...ARGS, section: 'unread', limit: 2 },
      deps
    );
    expect(summary.results).toHaveLength(2);
    expect(summary.results[0].reason).toBe('dispatch_error');
    expect(summary.results[1].reason).toBe('dispatch_error');
  });
});

describe('createSupabaseSectionManageDeps (store adapter)', () => {
  // Minimal thenable chain: every query returns its table's canned
  // rows (the test supplies exactly the rows that would match).
  function fakeDb(tables: Record<string, Record<string, unknown>[]>) {
    const chainFor = (table: string) => {
      const rows = tables[table] ?? [];
      const chain: Record<string, (...args: unknown[]) => unknown> = {};
      for (const m of ['select', 'eq', 'in', 'order', 'limit']) {
        chain[m] = () => chain;
      }
      chain.maybeSingle = async () => ({ data: rows[0] ?? null, error: null });
      (chain as unknown as Record<string, unknown>).then = (
        resolve: (v: unknown) => void
      ) => resolve({ data: rows, error: null });
      return chain;
    };
    return {
      from: (table: string) => chainFor(table),
    } as unknown as SupabaseClient;
  }

  it('maps conversation + order + deal + latest-message rows onto a manageable chat', async () => {
    const db = fakeDb({
      conversations: [
        {
          id: 'c1',
          contact_id: 'ct1',
          status: 'open',
          assigned_agent_id: null,
          ai_autoreply_disabled: false,
          ai_autoreply_override: true,
          ai_reply_count: 3,
          unread_count: 2,
          last_message_at: iso(NOW - HOUR),
          last_inbound_at: iso(NOW - HOUR),
          last_reply_at: iso(NOW - 2 * HOUR),
          created_at: iso(NOW - 30 * 24 * HOUR),
          contact: {
            id: 'ct1',
            name: 'Ayesha',
            phone: '+92 300 1111111',
            created_at: iso(NOW - 30 * 24 * HOUR),
            updated_at: iso(NOW - 30 * 24 * HOUR),
            contact_tags: [],
          },
        },
      ],
      orders: [
        { conversation_id: 'c1', status: 'delivered', needs_review: false },
      ],
      deals: [{ conversation_id: 'c1', status: 'open' }],
      messages: [
        {
          conversation_id: 'c1',
          message_id: 'wamid.9',
          created_at: iso(NOW - HOUR),
        },
        {
          conversation_id: 'c1',
          message_id: 'wamid.8',
          created_at: iso(NOW - 2 * HOUR),
        },
      ],
    });
    const deps = createSupabaseSectionManageDeps(db, 'acc-1');
    const chats = await deps.listChats();
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({
      id: 'c1',
      contactName: 'Ayesha',
      aiOverride: true,
      supportMode: false,
      orders: [{ status: 'delivered', needs_review: false }],
      deals: [{ status: 'open' }],
      latestInboundWamid: 'wamid.9',
    });
    const freshState = await deps.refreshChat('c1');
    expect(freshState).toMatchObject({
      aiDisabled: false,
      aiOverride: true,
      replyCount: 3,
    });
  });

  it('a failed candidate list means nothing to manage, not a throw', async () => {
    const db = {
      from: () => ({
        select: () => ({
          order: () => ({
            limit: async () => ({ data: null, error: { message: 'boom' } }),
          }),
        }),
      }),
    } as unknown as SupabaseClient;
    const deps = createSupabaseSectionManageDeps(db, 'acc-1');
    await expect(deps.listChats()).resolves.toEqual([]);
  });
});
