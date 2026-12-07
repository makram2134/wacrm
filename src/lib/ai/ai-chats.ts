import { BULK_AI_CHATS_MAX_ROWS } from './autoreply-transitions'

/**
 * AI Chats manager data — the conversations with AI pinned ON
 * (`conversations.ai_autoreply_override = true`).
 *
 * One query, account-scoped: the contact is embedded in the same
 * select (PostgREST join), so the page renders name / number / last
 * activity without an N+1 per row.
 */

export interface PinnedAiChat {
  id: string
  contactName: string | null
  contactPhone: string | null
  lastMessageAt: string | null
  lastInboundAt: string | null
  /** Latest message text, for the row preview. */
  lastMessageText: string | null
  /**
   * Unread inbound count. Bumped server-side on every inbound
   * (`bump_conversation_on_inbound`, migration 037) and reset to 0
   * in the DB only when an agent opens the thread
   * (`message-thread.tsx` reset effect) — the AI's typing indicator
   * marks the message read on Meta's side only, so it never clears
   * this. `> 0` therefore means "the user has not opened this
   * thread since the last inbound" — exactly the "AI is handling it
   * and you haven't seen it yet" signal.
   */
  unreadCount: number
  aiAutoreplyDisabled: boolean
  aiAutoreplyOverride: boolean
  assignedAgentId: string | null
}

/** Minimal structural shape of the Supabase client this loader needs. */
export interface PinnedChatsDb {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (column: string, value: unknown) => {
        eq: (column: string, value: unknown) => {
          order: (
            column: string,
            options: { ascending: boolean },
          ) => {
            limit: (n: number) => PromiseLike<{
              data: unknown
              error: { message: string } | null
            }>
          }
        }
      }
    }
  }
}

interface RawPinnedRow {
  id: string
  last_message_at?: string | null
  last_inbound_at?: string | null
  last_message_text?: string | null
  unread_count?: number | null
  ai_autoreply_disabled?: boolean | null
  ai_autoreply_override?: boolean | null
  assigned_agent_id?: string | null
  contact?: { name?: string | null; phone?: string | null } | null
}

function normalizePinnedRow(raw: RawPinnedRow): PinnedAiChat {
  return {
    id: raw.id,
    contactName: raw.contact?.name ?? null,
    contactPhone: raw.contact?.phone ?? null,
    lastMessageAt: raw.last_message_at ?? null,
    lastInboundAt: raw.last_inbound_at ?? null,
    lastMessageText: raw.last_message_text ?? null,
    unreadCount: raw.unread_count ?? 0,
    aiAutoreplyDisabled: raw.ai_autoreply_disabled ?? false,
    aiAutoreplyOverride: raw.ai_autoreply_override ?? false,
    assignedAgentId: raw.assigned_agent_id ?? null,
  }
}

/**
 * "AI is handling this and you haven't seen it yet": a pinned-on
 * chat with unread messages. Opening the thread resets
 * `unread_count` to 0 (see the PinnedAiChat doc), so the chat drops
 * out of this set the moment the user clicks into it.
 */
export function isUnseenAiChat(chat: PinnedAiChat): boolean {
  return chat.unreadCount > 0
}

/** The pinned-on chats the user has not opened yet, in list order. */
export function filterUnseenAiChats(chats: PinnedAiChat[]): PinnedAiChat[] {
  return chats.filter(isUnseenAiChat)
}

/**
 * Lists the account's pinned-on chats, most recently active first.
 * Capped at BULK_AI_CHATS_MAX_ROWS — the same bound the bulk actions
 * use — so the manager view and the bulk "Turn OFF all" always agree
 * on which chats they cover. Throws on a database error.
 */
export async function listPinnedAiChats(
  db: PinnedChatsDb,
  accountId: string,
): Promise<PinnedAiChat[]> {
  const { data, error } = await db
    .from('conversations')
    .select(
      'id, last_message_at, last_inbound_at, last_message_text, unread_count, ai_autoreply_disabled, ai_autoreply_override, assigned_agent_id, contact:contacts(name, phone)',
    )
    .eq('account_id', accountId)
    .eq('ai_autoreply_override', true)
    .order('last_message_at', { ascending: false })
    .limit(BULK_AI_CHATS_MAX_ROWS)

  if (error) throw new Error(error.message)
  const rows = (data ?? []) as RawPinnedRow[]
  return rows.map(normalizePinnedRow)
}
