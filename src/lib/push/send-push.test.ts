import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Messaging } from 'firebase-admin/messaging';
import { sendNewMessagePushWith } from './send-push';

const ACCOUNT_ID = '11111111-1111-1111-1111-111111111111';

interface FakeDb {
  tokens: string[];
  unreadCounts: number[];
  deletedTokens: string[];
}

function fakeAdmin(db: FakeDb): SupabaseClient {
  return {
    from: (table: string) => {
      if (table === 'device_tokens') {
        return {
          select: () => ({
            eq: async () => ({
              data: db.tokens.map((token) => ({ token })),
              error: null,
            }),
          }),
          delete: () => ({
            eq: () => ({
              in: async (_column: string, values: string[]) => {
                db.deletedTokens.push(...values);
                return { data: null, error: null };
              },
            }),
          }),
        };
      }
      // conversations
      return {
        select: () => ({
          eq: () => ({
            gt: async () => ({
              data: db.unreadCounts.map((unread_count) => ({ unread_count })),
              error: null,
            }),
          }),
        }),
      };
    },
  } as unknown as SupabaseClient;
}

function fakeMessaging(results: { success: boolean; code?: string }[]): {
  messaging: Messaging;
  calls: { tokens: string[]; data: Record<string, string> }[];
} {
  const calls: { tokens: string[]; data: Record<string, string> }[] = [];
  const messaging = {
    sendEachForMulticast: async (message: {
      tokens: string[];
      data: Record<string, string>;
    }) => {
      calls.push({ tokens: message.tokens, data: message.data });
      return {
        successCount: results.filter((r) => r.success).length,
        failureCount: results.filter((r) => !r.success).length,
        responses: results.map((r) =>
          r.success
            ? { success: true }
            : {
                success: false,
                error: { code: r.code ?? 'messaging/internal-error' },
              }
        ),
      };
    },
  } as unknown as Messaging;
  return { messaging, calls };
}

const INPUT = {
  accountId: ACCOUNT_ID,
  title: 'Ayesha Khan',
  body: 'Assalam-o-Alaikum, mujhe price chahiye',
  conversationId: 'conv-1',
};

describe('sendNewMessagePushWith', () => {
  it('sends a data-only push with the total unread count', async () => {
    const db: FakeDb = {
      tokens: ['tok-1', 'tok-2'],
      unreadCounts: [2, 3],
      deletedTokens: [],
    };
    const { messaging, calls } = fakeMessaging([
      { success: true },
      { success: true },
    ]);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});

    await sendNewMessagePushWith(INPUT, messaging, fakeAdmin(db));

    expect(calls).toHaveLength(1);
    expect(calls[0].tokens).toEqual(['tok-1', 'tok-2']);
    expect(calls[0].data).toEqual({
      title: 'Ayesha Khan',
      body: 'Assalam-o-Alaikum, mujhe price chahiye',
      conversation_id: 'conv-1',
      unread_count: '5',
    });
    expect(db.deletedTokens).toEqual([]);
    info.mockRestore();
  });

  it('sends nothing when the account has no devices', async () => {
    const db: FakeDb = { tokens: [], unreadCounts: [1], deletedTokens: [] };
    const { messaging, calls } = fakeMessaging([]);
    await sendNewMessagePushWith(INPUT, messaging, fakeAdmin(db));
    expect(calls).toHaveLength(0);
  });

  it('deduplicates tokens and prunes unregistered ones', async () => {
    const db: FakeDb = {
      tokens: ['tok-1', 'tok-1', 'tok-stale'],
      unreadCounts: [1],
      deletedTokens: [],
    };
    const { messaging, calls } = fakeMessaging([
      { success: true },
      { success: false, code: 'messaging/registration-token-not-registered' },
    ]);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});

    await sendNewMessagePushWith(INPUT, messaging, fakeAdmin(db));

    expect(calls[0].tokens).toEqual(['tok-1', 'tok-stale']);
    expect(db.deletedTokens).toEqual(['tok-stale']);
    info.mockRestore();
  });

  it('keeps tokens that fail with a transient error', async () => {
    const db: FakeDb = {
      tokens: ['tok-1'],
      unreadCounts: [],
      deletedTokens: [],
    };
    const { messaging } = fakeMessaging([
      { success: false, code: 'messaging/internal-error' },
    ]);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});

    await sendNewMessagePushWith(INPUT, messaging, fakeAdmin(db));

    expect(db.deletedTokens).toEqual([]);
    info.mockRestore();
  });

  it('never throws when the send itself fails', async () => {
    const db: FakeDb = {
      tokens: ['tok-1'],
      unreadCounts: [],
      deletedTokens: [],
    };
    const messaging = {
      sendEachForMulticast: async () => {
        throw new Error('FCM down');
      },
    } as unknown as Messaging;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      sendNewMessagePushWith(INPUT, messaging, fakeAdmin(db))
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});
