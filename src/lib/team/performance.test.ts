import { describe, it, expect } from 'vitest';

import {
  clampPerformanceDays,
  computeAgentStats,
  type PerformanceMessageRow,
} from './performance';

const members = [
  { user_id: 'a', full_name: 'Ana' },
  { user_id: 'b', full_name: 'Bilal' },
];

function msg(
  conversation_id: string,
  sender_type: string,
  sender_id: string | null,
  created_at: string
): PerformanceMessageRow {
  return { conversation_id, sender_type, sender_id, created_at };
}

describe('clampPerformanceDays', () => {
  it('defaults to 30 and clamps to 1..90', () => {
    expect(clampPerformanceDays(undefined)).toBe(30);
    expect(clampPerformanceDays(7)).toBe(7);
    expect(clampPerformanceDays(0)).toBe(1);
    expect(clampPerformanceDays(200)).toBe(90);
    expect(clampPerformanceDays('30')).toBe(30);
  });
});

describe('computeAgentStats', () => {
  it('lists every member, even with zero activity', () => {
    const stats = computeAgentStats(members, [], [], new Map());
    expect(stats).toEqual([
      {
        user_id: 'a',
        full_name: 'Ana',
        replies_sent: 0,
        orders_created: 0,
        first_responses: 0,
        avg_first_response_minutes: null,
      },
      {
        user_id: 'b',
        full_name: 'Bilal',
        replies_sent: 0,
        orders_created: 0,
        first_responses: 0,
        avg_first_response_minutes: null,
      },
    ]);
  });

  it('counts agent replies and orders created', () => {
    const stats = computeAgentStats(
      members,
      [
        msg('c1', 'agent', 'a', '2026-12-08T10:00:00Z'),
        msg('c1', 'agent', 'a', '2026-12-08T10:05:00Z'),
        msg('c1', 'agent', 'b', '2026-12-08T10:06:00Z'),
        msg('c1', 'bot', null, '2026-12-08T10:01:00Z'),
      ],
      [{ user_id: 'a' }, { user_id: 'a' }, { user_id: null }],
      new Map()
    );
    expect(stats[0].replies_sent).toBe(2);
    expect(stats[0].orders_created).toBe(2);
    expect(stats[1].replies_sent).toBe(1);
    expect(stats[1].orders_created).toBe(0);
  });

  it('averages first-response time per agent', () => {
    const stats = computeAgentStats(
      members,
      [
        msg('c1', 'customer', null, '2026-12-08T10:00:00Z'),
        msg('c1', 'agent', 'a', '2026-12-08T10:04:00Z'),
        msg('c1', 'agent', 'a', '2026-12-08T10:10:00Z'),
        msg('c2', 'customer', null, '2026-12-08T11:00:00Z'),
        msg('c2', 'agent', 'b', '2026-12-08T11:10:00Z'),
      ],
      [],
      new Map()
    );
    expect(stats[0].first_responses).toBe(1);
    expect(stats[0].avg_first_response_minutes).toBe(4);
    expect(stats[1].first_responses).toBe(1);
    expect(stats[1].avg_first_response_minutes).toBe(10);
  });

  it('attributes a bot first-reply to the conversation assignee', () => {
    const stats = computeAgentStats(
      members,
      [
        msg('c1', 'customer', null, '2026-12-08T10:00:00Z'),
        msg('c1', 'bot', null, '2026-12-08T10:02:00Z'),
        msg('c1', 'agent', 'a', '2026-12-08T10:05:00Z'),
      ],
      [],
      new Map([['c1', 'b']])
    );
    expect(stats[1].first_responses).toBe(1);
    expect(stats[1].avg_first_response_minutes).toBe(2);
    expect(stats[0].first_responses).toBe(0);
  });

  it('ignores chats with no customer message in the window', () => {
    const stats = computeAgentStats(
      members,
      [msg('c1', 'agent', 'a', '2026-12-08T10:00:00Z')],
      [],
      new Map()
    );
    expect(stats[0].first_responses).toBe(0);
    expect(stats[0].avg_first_response_minutes).toBe(null);
  });

  it('ignores a bot first-reply with no assignee', () => {
    const stats = computeAgentStats(
      members,
      [
        msg('c1', 'customer', null, '2026-12-08T10:00:00Z'),
        msg('c1', 'bot', null, '2026-12-08T10:01:00Z'),
      ],
      [],
      new Map()
    );
    expect(stats[0].first_responses).toBe(0);
    expect(stats[1].first_responses).toBe(0);
  });
});
