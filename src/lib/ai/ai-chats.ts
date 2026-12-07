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
    aiAutoreplyDisabled: raw.ai_autoreply_disabled ?? false,
    aiAutoreplyOverride: raw.ai_autoreply_override ?? false,
    assignedAgentId: raw.assigned_agent_id ?? null,
  }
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
      'id, last_message_at, last_inbound_at, ai_autoreply_disabled, ai_autoreply_override, assigned_agent_id, contact:contacts(name, phone)',
    )
    .eq('account_id', accountId)
    .eq('ai_autoreply_override', true)
    .order('last_message_at', { ascending: false })
    .limit(BULK_AI_CHATS_MAX_ROWS)

  if (error) throw new Error(error.message)
  const rows = (data ?? []) as RawPinnedRow[]
  return rows.map(normalizePinnedRow)
}
