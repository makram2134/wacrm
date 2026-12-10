import type { Conversation } from '@/types';
import type { ChatLabel } from './chat-labels';

/**
 * Inbox sections (2026-12-10, user order) — computed filters over
 * live data. The AI sorts customers into them automatically: no
 * section is ever assigned by hand, and no section is stored —
 * every render re-derives membership from the conversation row
 * plus its live chat label (see ./chat-labels), so a chat moves
 * sections the moment its state changes.
 *
 * Exact definitions (all evaluated against `now`):
 *   unread     — unread_count > 0.
 *   today      — last message arrived on today's local calendar day.
 *   last24h    — last message arrived within the last 24 hours
 *                (1 minute of future clock skew tolerated).
 *   completed  — label is VERIFIED (delivered order / won deal).
 *   processing — label is PROCESSING (open order / open deal).
 *   no-reply   — the customer messaged and we have NEVER replied
 *                in this thread (last_reply_at is null), and the
 *                chat is not closed. "No reply from the start".
 * A chat can belong to several sections at once (e.g. unread +
 * today + processing); the list shows it under whichever section
 * is selected, and "all" in the manage route de-duplicates.
 */

export const INBOX_SECTIONS = [
  'unread',
  'today',
  'last24h',
  'completed',
  'processing',
  'no-reply',
] as const;

export type InboxSection = (typeof INBOX_SECTIONS)[number];

/** Display text for the section buttons. */
export const INBOX_SECTION_TEXT: Record<InboxSection, string> = {
  unread: 'Unread',
  today: 'Today',
  last24h: 'Last 24h',
  completed: 'Completed',
  processing: 'Processing',
  'no-reply': 'No Reply',
};

export function isInboxSection(value: unknown): value is InboxSection {
  return (
    typeof value === 'string' &&
    (INBOX_SECTIONS as readonly string[]).includes(value)
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;

function isToday(iso: string | undefined, now: number): boolean {
  if (!iso) return false;
  const d = new Date(iso);
  const n = new Date(now);
  return (
    d.getFullYear() === n.getFullYear() &&
    d.getMonth() === n.getMonth() &&
    d.getDate() === n.getDate()
  );
}

function isWithinLast24h(iso: string | undefined, now: number): boolean {
  if (!iso) return false;
  const t = new Date(iso).getTime();
  return t <= now + 60_000 && now - t <= DAY_MS;
}

/**
 * Every section this conversation belongs to right now.
 * `label` is the live chat label for this conversation (null when
 * it has none) — the caller gets it from the labels batch; the
 * sections that need no label read straight off the row.
 */
export function sectionMembership(
  conversation: Conversation,
  label: ChatLabel | null,
  now: number
): InboxSection[] {
  const sections: InboxSection[] = [];
  if (conversation.unread_count > 0) sections.push('unread');
  if (isToday(conversation.last_message_at, now)) sections.push('today');
  if (isWithinLast24h(conversation.last_message_at, now))
    sections.push('last24h');
  if (label === 'verified') sections.push('completed');
  if (label === 'processing') sections.push('processing');
  if (
    conversation.status !== 'closed' &&
    conversation.last_inbound_at != null &&
    conversation.last_reply_at == null
  )
    sections.push('no-reply');
  return sections;
}

/** Filter a list to one section. `labelById` maps conversation id → live label. */
export function applyInboxSection(
  conversations: Conversation[],
  section: InboxSection,
  now: number,
  labelById: ReadonlyMap<string, ChatLabel | null>
): Conversation[] {
  return conversations.filter((c) =>
    sectionMembership(c, labelById.get(c.id) ?? null, now).includes(section)
  );
}

/** Live counts for every section button, computed over the same list. */
export function countInboxSections(
  conversations: Conversation[],
  now: number,
  labelById: ReadonlyMap<string, ChatLabel | null>
): Record<InboxSection, number> {
  const counts: Record<InboxSection, number> = {
    unread: 0,
    today: 0,
    last24h: 0,
    completed: 0,
    processing: 0,
    'no-reply': 0,
  };
  for (const c of conversations) {
    for (const s of sectionMembership(c, labelById.get(c.id) ?? null, now)) {
      counts[s] += 1;
    }
  }
  return counts;
}
