import type { Conversation, Contact, Tag } from "@/types";

/**
 * Conversation select that embeds the contact plus its tags, so the Inbox
 * can filter conversations by contact tag without a second round-trip.
 * `contact_tags(tags(*))` returns the join rows; {@link normalizeConversation}
 * flattens them onto `contact.tags`.
 */
export const CONVERSATION_SELECT =
  "*, contact:contacts(*, contact_tags(tags(*)))";

/** Raw shape returned by {@link CONVERSATION_SELECT} before flattening. */
type RawContact = Contact & { contact_tags?: { tags: Tag | null }[] };
type RawConversation = Omit<Conversation, "contact"> & {
  contact?: RawContact | null;
};

/**
 * Flatten the embedded `contact_tags(tags(*))` join into `contact.tags`.
 * Safe to call on rows fetched with {@link CONVERSATION_SELECT}; a row with
 * no contact (e.g. a freshly-inserted conversation) passes through untouched.
 */
export function normalizeConversation(raw: RawConversation): Conversation {
  const rawContact = raw.contact;
  if (!rawContact) return raw as Conversation;

  const { contact_tags, ...contact } = rawContact;
  return {
    ...raw,
    contact: {
      ...contact,
      tags: (contact_tags ?? [])
        .map((ct) => ct.tags)
        .filter((t): t is Tag => t != null),
    },
  };
}

export function normalizeConversations(
  rows: RawConversation[],
): Conversation[] {
  return rows.map(normalizeConversation);
}

/**
 * Re-sync the open thread from a freshly fetched conversation list.
 *
 * The inbox keeps the open thread (`activeConversation`) as a separate
 * copy of the list row, and a list refetch — the only path that
 * re-reads rows from the DB (mount, realtime reconnect, tab visible,
 * manual refresh, window focus) — used to replace the list but never
 * touch the open thread. So a flag flipped elsewhere (another tab,
 * the AI Chats bulk actions, a dispatcher [[HANDOFF]] pause) left the
 * thread-header AI switch and banner showing the old state while the
 * list showed the new one — the 2026-12-07 sync discrepancy, where
 * the header showed AI ON for a chat the DB (and /ai-chats) had OFF.
 * Call this on every list load so the header heals with the list.
 *
 * Returns the same reference when nothing the thread header shows
 * changed (no re-render churn, no effect re-fires in the thread);
 * otherwise the fresh row. The unread badge stays suppressed for the
 * thread being read, mirroring the realtime UPDATE handler.
 */
export function syncActiveConversation(
  active: Conversation | null,
  loaded: Conversation[],
): Conversation | null {
  if (!active) return null;
  const fresh = loaded.find((c) => c.id === active.id);
  if (!fresh) return active;
  const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
  if (
    same(fresh.ai_autoreply_disabled, active.ai_autoreply_disabled) &&
    same(fresh.ai_autoreply_override, active.ai_autoreply_override) &&
    same(fresh.assigned_agent_id, active.assigned_agent_id) &&
    fresh.status === active.status &&
    same(fresh.ai_handoff_summary, active.ai_handoff_summary)
  ) {
    return active;
  }
  return { ...fresh, unread_count: 0 };
}

export interface ContactFilters {
  /** Tag ids; a conversation matches if its contact has ANY of them (OR). */
  tagIds: string[];
  /** Exact company match, or null for no company filter. */
  company: string | null;
}

/**
 * Whether a conversation passes the contact-based Inbox filters (issue #272).
 * Empty `tagIds` and null `company` are no-ops, so the default (no filters)
 * always matches. Tags use OR logic, consistent with Broadcast audiences.
 */
export function matchesContactFilters(
  conversation: Conversation,
  { tagIds, company }: ContactFilters,
): boolean {
  if (tagIds.length > 0) {
    const contactTagIds = conversation.contact?.tags ?? [];
    if (!contactTagIds.some((t) => tagIds.includes(t.id))) return false;
  }

  if (company !== null && conversation.contact?.company?.trim() !== company) {
    return false;
  }

  return true;
}
