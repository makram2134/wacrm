import { describe, expect, it } from 'vitest';
import type { Conversation } from '@/types';
import {
  applyInboxSection,
  countInboxSections,
  sectionMembership,
} from './inbox-sections';
import type { ChatLabel } from './chat-labels';

// 2026-12-10 09:00 local — tests use local-day math for "today",
// so fixtures sit on the same local day as NOW in any timezone
// only when the runner's TZ matches; use UTC-offset-safe times by
// building NOW from the local clock instead of a fixed string.
const NOW = new Date('2026-12-10T09:00:00').getTime();
const iso = (ms: number) => new Date(ms).toISOString();
const HOUR = 60 * 60 * 1000;

function conv(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'c1',
    user_id: 'u1',
    contact_id: 'ct1',
    status: 'open',
    unread_count: 0,
    created_at: iso(NOW - 30 * 24 * HOUR),
    updated_at: iso(NOW),
    last_message_at: iso(NOW - HOUR),
    last_inbound_at: iso(NOW - HOUR),
    last_reply_at: iso(NOW - 30 * 60 * 1000),
    ...overrides,
  };
}

const noLabels = new Map<string, ChatLabel | null>();

describe('sectionMembership', () => {
  it('unread + today + last24h for a fresh unread chat', () => {
    const c = conv({ unread_count: 2 });
    expect(sectionMembership(c, null, NOW)).toEqual([
      'unread',
      'today',
      'last24h',
    ]);
  });

  it('today is a local calendar day, last24h is a rolling window', () => {
    // Yesterday, 25h ago: neither today nor last24h.
    const old = conv({ last_message_at: iso(NOW - 25 * HOUR) });
    expect(sectionMembership(old, null, NOW)).toEqual([]);
    // 23h ago but yesterday (before midnight): last24h only.
    const startOfToday = new Date(NOW);
    startOfToday.setHours(0, 0, 0, 0);
    const yesterdayLate = conv({
      last_message_at: iso(startOfToday.getTime() - 60 * 1000),
    });
    const sections = sectionMembership(yesterdayLate, null, NOW);
    expect(sections).toContain('last24h');
    expect(sections).not.toContain('today');
  });

  it('completed follows the VERIFIED label, processing the PROCESSING label', () => {
    expect(sectionMembership(conv(), 'verified', NOW)).toContain('completed');
    expect(sectionMembership(conv(), 'processing', NOW)).toContain(
      'processing'
    );
    expect(sectionMembership(conv(), 'pending', NOW)).not.toContain(
      'completed'
    );
    expect(sectionMembership(conv(), 'new_customer', NOW)).not.toContain(
      'processing'
    );
  });

  it('no-reply means the customer wrote and we NEVER replied', () => {
    const neverReplied = conv({ last_reply_at: null });
    expect(sectionMembership(neverReplied, null, NOW)).toContain('no-reply');
    // Replied once, even before the latest inbound, is not no-reply.
    expect(sectionMembership(conv(), null, NOW)).not.toContain('no-reply');
    // No inbound at all (e.g. owner-started chat) is not no-reply.
    expect(
      sectionMembership(
        conv({ last_inbound_at: null, last_reply_at: null }),
        null,
        NOW
      )
    ).not.toContain('no-reply');
    // Closed without a reply is not no-reply either.
    expect(
      sectionMembership(
        conv({ status: 'closed', last_reply_at: null }),
        null,
        NOW
      )
    ).not.toContain('no-reply');
  });

  it('a chat can sit in several sections at once', () => {
    const c = conv({ unread_count: 1, last_reply_at: null });
    expect(sectionMembership(c, 'processing', NOW)).toEqual([
      'unread',
      'today',
      'last24h',
      'processing',
      'no-reply',
    ]);
  });
});

describe('applyInboxSection + countInboxSections', () => {
  const a = conv({ id: 'a', unread_count: 3 });
  const b = conv({
    id: 'b',
    unread_count: 0,
    last_message_at: iso(NOW - 25 * HOUR),
  });
  const labels = new Map<string, ChatLabel | null>([
    ['a', 'processing'],
    ['b', 'verified'],
  ]);
  const list = [a, b];

  it('filters by live membership', () => {
    expect(
      applyInboxSection(list, 'unread', NOW, labels).map((c) => c.id)
    ).toEqual(['a']);
    expect(
      applyInboxSection(list, 'completed', NOW, labels).map((c) => c.id)
    ).toEqual(['b']);
    expect(
      applyInboxSection(list, 'processing', NOW, labels).map((c) => c.id)
    ).toEqual(['a']);
    expect(
      applyInboxSection(list, 'today', NOW, labels).map((c) => c.id)
    ).toEqual(['a']);
  });

  it('counts every section over the same list', () => {
    const counts = countInboxSections(list, NOW, labels);
    expect(counts).toMatchObject({
      unread: 1,
      today: 1,
      last24h: 1,
      completed: 1,
      processing: 1,
      'no-reply': 0,
    });
  });

  it('a missing label entry behaves as no label', () => {
    expect(applyInboxSection(list, 'completed', NOW, noLabels)).toEqual([]);
  });
});
