import { describe, it, expect } from 'vitest';

import { selectNextAgent, type RotationMember } from './round-robin';

const members: RotationMember[] = [
  { user_id: 'a', status: 'available' },
  { user_id: 'b', status: 'available' },
  { user_id: 'c', status: 'available' },
];

describe('selectNextAgent', () => {
  it('starts at the first member with no pointer', () => {
    expect(selectNextAgent(members, null, new Map(), 10)).toEqual({
      userId: 'a',
      reason: 'assigned',
    });
  });

  it('rotates past the pointer and wraps around', () => {
    expect(selectNextAgent(members, 'a', new Map(), 10).userId).toBe('b');
    expect(selectNextAgent(members, 'b', new Map(), 10).userId).toBe('c');
    expect(selectNextAgent(members, 'c', new Map(), 10).userId).toBe('a');
  });

  it('skips busy and offline members in the rotation', () => {
    const withBusy: RotationMember[] = [
      { user_id: 'a', status: 'available' },
      { user_id: 'b', status: 'busy' },
      { user_id: 'c', status: 'offline' },
      { user_id: 'd', status: 'available' },
    ];
    expect(selectNextAgent(withBusy, 'a', new Map(), 10).userId).toBe('d');
    expect(selectNextAgent(withBusy, 'd', new Map(), 10).userId).toBe('a');
  });

  it('skips members at the open-chat cap', () => {
    const counts = new Map([['a', 10]]);
    expect(selectNextAgent(members, null, counts, 10).userId).toBe('b');
  });

  it('reports no_available_agents when nobody is available', () => {
    const offline = members.map((m) => ({ ...m, status: 'offline' as const }));
    expect(selectNextAgent(offline, null, new Map(), 10)).toEqual({
      userId: null,
      reason: 'no_available_agents',
    });
  });

  it('reports all_at_capacity when every available agent is full', () => {
    const counts = new Map([
      ['a', 10],
      ['b', 10],
      ['c', 10],
    ]);
    expect(selectNextAgent(members, null, counts, 10)).toEqual({
      userId: null,
      reason: 'all_at_capacity',
    });
  });

  it('treats an unknown pointer as start-of-list', () => {
    expect(selectNextAgent(members, 'gone', new Map(), 10).userId).toBe('a');
  });

  it('returns null for an empty member list', () => {
    expect(selectNextAgent([], null, new Map(), 10)).toEqual({
      userId: null,
      reason: 'no_available_agents',
    });
  });
});
