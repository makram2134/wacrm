import { describe, expect, it, vi } from 'vitest'
import { BULK_AI_CHATS_MAX_ROWS } from './autoreply-transitions'
import {
  filterUnseenAiChats,
  isUnseenAiChat,
  listPinnedAiChats,
  type PinnedAiChat,
  type PinnedChatsDb,
} from './ai-chats'

function fakeDb(rows: unknown[] | null, error: { message: string } | null = null) {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const chain: Record<string, (...args: unknown[]) => unknown> = {}
  const record = (method: string) => (...args: unknown[]) => {
    calls.push({ method, args })
    return chain
  }
  // The chain is thenable: awaiting it resolves the fixture rows.
  ;(chain as unknown as Record<string, unknown>).then = (
    resolve: (v: unknown) => void,
  ) => resolve({ data: rows, error })
  for (const m of ['select', 'eq', 'order', 'limit']) chain[m] = record(m)
  const db = { from: vi.fn(() => chain) } as unknown as PinnedChatsDb
  return { db, calls }
}

describe('listPinnedAiChats', () => {
  it('returns pinned-on chats with the contact flattened, most recent first', async () => {
    const { db, calls } = fakeDb([
      {
        id: 'c1',
        last_message_at: '2026-12-07T10:00:00Z',
        last_inbound_at: '2026-12-07T09:00:00Z',
        last_message_text: 'TikTok followers chahiye',
        unread_count: 2,
        ai_autoreply_disabled: false,
        ai_autoreply_override: true,
        assigned_agent_id: null,
        contact: { name: 'Ayesha', phone: '+92 300 1111111' },
      },
      {
        id: 'c2',
        last_message_at: null,
        last_inbound_at: null,
        last_message_text: null,
        unread_count: 0,
        ai_autoreply_disabled: true,
        ai_autoreply_override: true,
        assigned_agent_id: 'agent-1',
        contact: null,
      },
    ])
    const chats = await listPinnedAiChats(db, 'acc-1')
    expect(chats).toEqual([
      {
        id: 'c1',
        contactName: 'Ayesha',
        contactPhone: '+92 300 1111111',
        lastMessageAt: '2026-12-07T10:00:00Z',
        lastInboundAt: '2026-12-07T09:00:00Z',
        lastMessageText: 'TikTok followers chahiye',
        unreadCount: 2,
        aiAutoreplyDisabled: false,
        aiAutoreplyOverride: true,
        assignedAgentId: null,
      },
      {
        id: 'c2',
        contactName: null,
        contactPhone: null,
        lastMessageAt: null,
        lastInboundAt: null,
        lastMessageText: null,
        unreadCount: 0,
        aiAutoreplyDisabled: true,
        aiAutoreplyOverride: true,
        assignedAgentId: 'agent-1',
      },
    ])
    // Account-scoped, pinned-only, most-recent first, capped.
    expect(calls).toContainEqual({
      method: 'eq',
      args: ['account_id', 'acc-1'],
    })
    expect(calls).toContainEqual({
      method: 'eq',
      args: ['ai_autoreply_override', true],
    })
    expect(calls).toContainEqual({
      method: 'order',
      args: ['last_message_at', { ascending: false }],
    })
    expect(calls).toContainEqual({
      method: 'limit',
      args: [BULK_AI_CHATS_MAX_ROWS],
    })
  })

  it('throws on a database error', async () => {
    const { db } = fakeDb(null, { message: 'boom' })
    await expect(listPinnedAiChats(db, 'acc-1')).rejects.toThrow('boom')
  })

  it('returns an empty list when nothing is pinned on', async () => {
    const { db } = fakeDb([])
    await expect(listPinnedAiChats(db, 'acc-1')).resolves.toEqual([])
  })
})

describe('isUnseenAiChat / filterUnseenAiChats', () => {
  const chat = (overrides: Partial<PinnedAiChat>): PinnedAiChat => ({
    id: 'c1',
    contactName: 'Ayesha',
    contactPhone: '+92 300 1111111',
    lastMessageAt: '2026-12-07T10:00:00Z',
    lastInboundAt: '2026-12-07T09:00:00Z',
    lastMessageText: 'TikTok followers chahiye',
    unreadCount: 0,
    aiAutoreplyDisabled: false,
    aiAutoreplyOverride: true,
    assignedAgentId: null,
    ...overrides,
  })

  it('a pinned-on chat with unread messages is unseen', () => {
    expect(isUnseenAiChat(chat({ unreadCount: 3 }))).toBe(true)
  })

  it('a pinned-on chat with nothing unread is seen — opening the thread clears it', () => {
    // unread_count is reset to 0 when the agent opens the thread, so
    // a chat at 0 has been clicked into (or has no new messages).
    expect(isUnseenAiChat(chat({ unreadCount: 0 }))).toBe(false)
  })

  it('keeps only the unseen chats, in list order', () => {
    const chats = [
      chat({ id: 'c1', unreadCount: 2 }),
      chat({ id: 'c2', unreadCount: 0 }),
      chat({ id: 'c3', unreadCount: 1 }),
    ]
    expect(filterUnseenAiChats(chats).map((c) => c.id)).toEqual(['c1', 'c3'])
  })

  it('returns an empty list when every pinned-on chat has been opened', () => {
    expect(
      filterUnseenAiChats([
        chat({ id: 'c1', unreadCount: 0 }),
        chat({ id: 'c2', unreadCount: 0 }),
      ]),
    ).toEqual([])
  })
})
