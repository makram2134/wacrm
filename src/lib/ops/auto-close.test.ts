import { describe, it, expect } from 'vitest';

import {
  selectConversationsToClose,
  type InactivityCandidate,
} from './auto-close';

const NOW = new Date('2026-12-08T12:00:00Z');

function candidate(
  overrides: Partial<InactivityCandidate> & { id: string }
): InactivityCandidate {
  return {
    status: 'open',
    last_message_at: '2026-11-01T12:00:00Z',
    created_at: '2026-11-01T12:00:00Z',
    ...overrides,
  };
}

describe('selectConversationsToClose', () => {
  it('closes open chats older than the threshold', () => {
    const ids = selectConversationsToClose([candidate({ id: 'old' })], 30, NOW);
    expect(ids).toEqual(['old']);
  });

  it('keeps chats active within the threshold', () => {
    const ids = selectConversationsToClose(
      [candidate({ id: 'fresh', last_message_at: '2026-12-01T12:00:00Z' })],
      30,
      NOW
    );
    expect(ids).toEqual([]);
  });

  it('treats the cutoff as strictly older (exactly N days stays open)', () => {
    const ids = selectConversationsToClose(
      [candidate({ id: 'edge', last_message_at: '2026-11-08T12:00:00Z' })],
      30,
      NOW
    );
    expect(ids).toEqual([]);
  });

  it('closes pending chats too', () => {
    const ids = selectConversationsToClose(
      [candidate({ id: 'pending', status: 'pending' })],
      30,
      NOW
    );
    expect(ids).toEqual(['pending']);
  });

  it('never closes already-closed chats', () => {
    const ids = selectConversationsToClose(
      [candidate({ id: 'closed', status: 'closed' })],
      30,
      NOW
    );
    expect(ids).toEqual([]);
  });

  it('falls back to created_at when there are no messages', () => {
    const ids = selectConversationsToClose(
      [
        candidate({
          id: 'no-messages',
          last_message_at: null,
          created_at: '2026-10-01T00:00:00Z',
        }),
        candidate({
          id: 'new-no-messages',
          last_message_at: null,
          created_at: '2026-12-07T00:00:00Z',
        }),
      ],
      30,
      NOW
    );
    expect(ids).toEqual(['no-messages']);
  });

  it('never closes chats with no datable activity', () => {
    const ids = selectConversationsToClose(
      [candidate({ id: 'undated', last_message_at: null, created_at: null })],
      30,
      NOW
    );
    expect(ids).toEqual([]);
  });

  it('never closes chats with unparseable timestamps', () => {
    const ids = selectConversationsToClose(
      [
        candidate({
          id: 'garbage',
          last_message_at: 'not-a-date',
          created_at: 'also-not-a-date',
        }),
      ],
      30,
      NOW
    );
    expect(ids).toEqual([]);
  });

  it('respects a custom threshold', () => {
    const list = [
      candidate({ id: 'a', last_message_at: '2026-11-20T12:00:00Z' }),
      candidate({ id: 'b', last_message_at: '2026-12-05T12:00:00Z' }),
    ];
    expect(selectConversationsToClose(list, 7, NOW)).toEqual(['a']);
    expect(selectConversationsToClose(list, 30, NOW)).toEqual([]);
  });
});
