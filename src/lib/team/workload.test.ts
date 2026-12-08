import { describe, it, expect } from 'vitest';

import {
  countOpenChatsByAgent,
  DEFAULT_MAX_OPEN_CHATS,
  isValidMaxOpenChats,
  pickLeastLoadedAgent,
} from './workload';

describe('isValidMaxOpenChats', () => {
  it('accepts integers within 1..100', () => {
    expect(isValidMaxOpenChats(1)).toBe(true);
    expect(isValidMaxOpenChats(10)).toBe(true);
    expect(isValidMaxOpenChats(100)).toBe(true);
  });

  it('rejects out-of-range, fractional and non-numeric values', () => {
    expect(isValidMaxOpenChats(0)).toBe(false);
    expect(isValidMaxOpenChats(101)).toBe(false);
    expect(isValidMaxOpenChats(2.5)).toBe(false);
    expect(isValidMaxOpenChats('10')).toBe(false);
    expect(isValidMaxOpenChats(null)).toBe(false);
    expect(isValidMaxOpenChats(undefined)).toBe(false);
  });

  it('defaults to 10', () => {
    expect(DEFAULT_MAX_OPEN_CHATS).toBe(10);
  });
});

describe('countOpenChatsByAgent', () => {
  it('counts open and pending chats per assignee', () => {
    const counts = countOpenChatsByAgent([
      { assigned_agent_id: 'a', status: 'open' },
      { assigned_agent_id: 'a', status: 'pending' },
      { assigned_agent_id: 'b', status: 'open' },
    ]);
    expect(counts.get('a')).toBe(2);
    expect(counts.get('b')).toBe(1);
  });

  it('ignores closed and unassigned chats', () => {
    const counts = countOpenChatsByAgent([
      { assigned_agent_id: 'a', status: 'closed' },
      { assigned_agent_id: null, status: 'open' },
      { assigned_agent_id: 'b', status: 'open' },
    ]);
    expect(counts.has('a')).toBe(false);
    expect(counts.get('b')).toBe(1);
  });
});

describe('pickLeastLoadedAgent', () => {
  const members = [
    { user_id: 'a', status: 'available' as const },
    { user_id: 'b', status: 'available' as const },
    { user_id: 'c', status: 'busy' as const },
  ];

  it('picks the least-loaded available agent', () => {
    const counts = new Map([
      ['a', 5],
      ['b', 2],
    ]);
    expect(pickLeastLoadedAgent(members, counts, 10)).toBe('b');
  });

  it('skips busy agents even when they are least loaded', () => {
    const counts = new Map([
      ['a', 5],
      ['b', 5],
      ['c', 0],
    ]);
    expect(pickLeastLoadedAgent(members, counts, 10)).toBe('a');
  });

  it('skips agents at the cap', () => {
    const counts = new Map([
      ['a', 10],
      ['b', 10],
    ]);
    expect(pickLeastLoadedAgent(members, counts, 10)).toBe(null);
  });

  it('returns null when nobody is available', () => {
    const offline = members.map((m) => ({ ...m, status: 'offline' as const }));
    expect(pickLeastLoadedAgent(offline, new Map(), 10)).toBe(null);
  });

  it('breaks load ties by list order', () => {
    expect(pickLeastLoadedAgent(members, new Map(), 10)).toBe('a');
  });
});
