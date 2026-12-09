import type { SupabaseClient } from '@supabase/supabase-js'
import { isSupportConversation } from './support'
import { isAiToggleOn } from './toggle'

/**
 * Owner lockout while AI is ON (Part 3) — server-side guard for the
 * inbox send route (`POST /api/whatsapp/send`).
 *
 * The composer lockout in the inbox is UI only: a stale client (or a
 * direct API call) could still double-reply next to the bot. This
 * helper re-runs the *effective* AI-on computation (`isAiToggleOn`,
 * the same one the thread-header switch shows) for the conversation
 * and says whether an owner send must be refused.
 *
 * Inputs (same six as `isAiToggleOn`):
 *   - account auto-reply: the `ai_configs` row — ON only when the row
 *     exists AND `is_active` AND `auto_reply_enabled` (mirrors what
 *     `GET /api/ai/config` reports as `configured && is_active &&
 *     auto_reply_enabled`). A direct select, not `loadAiConfig`: no
 *     key decryption is needed to answer "is auto-reply on", so a
 *     broken key can't fail the guard.
 *   - disabled / override / assigned agent: the conversation row the
 *     send route already loads (expanded select).
 *   - support mode: `isSupportConversation` (Support tag on the
 *     contact) — already fail-open internally.
 *   - active message automations: the same `new_message_received` /
 *     `keyword_match` lookup the dispatcher runs.
 *
 * Fail-open ONLY on a DB lookup error (logged): when the guard can't
 * establish the state it returns false and the send proceeds, so a
 * database blip never blocks the owner from replying. A successful
 * lookup showing AI on returns true and the route answers 409.
 *
 * The AI's own sends are unaffected: they go through
 * `engineSendText` / `engineSendMedia` (Meta direct), never through
 * the inbox send route, so this guard cannot block an AI reply.
 */
export interface OwnerSendGuardConversation {
  /** `conversations.ai_autoreply_disabled` — bot paused on this thread. */
  ai_autoreply_disabled?: boolean | null
  /** `conversations.ai_autoreply_override` — user pinned AI on here. */
  ai_autoreply_override?: boolean | null
  /** `conversations.assigned_agent_id` — a human owner. */
  assigned_agent_id?: string | null
  /** `conversations.contact_id` — needed for the Support-tag lookup. */
  contact_id?: string | null
}

export async function isOwnerSendBlockedByAi(args: {
  db: SupabaseClient
  accountId: string
  conversation: OwnerSendGuardConversation
}): Promise<boolean> {
  const { db, accountId, conversation } = args
  try {
    const [configResult, automationsResult, supportMode] = await Promise.all([
      db
        .from('ai_configs')
        .select('is_active, auto_reply_enabled')
        .eq('account_id', accountId)
        .maybeSingle(),
      db
        .from('automations')
        .select('id')
        .eq('account_id', accountId)
        .eq('is_active', true)
        .in('trigger_type', ['new_message_received', 'keyword_match'])
        .limit(1),
      conversation.contact_id
        ? isSupportConversation(db, accountId, conversation.contact_id)
        : Promise.resolve(false),
    ])

    if (configResult.error) {
      console.error(
        '[ai lockout] ai_configs lookup failed, failing open (send allowed):',
        configResult.error,
      )
      return false
    }
    if (automationsResult.error) {
      console.error(
        '[ai lockout] automations lookup failed, failing open (send allowed):',
        automationsResult.error,
      )
      return false
    }

    return isAiToggleOn({
      accountAutoReplyOn:
        configResult.data?.is_active === true &&
        configResult.data?.auto_reply_enabled === true,
      disabled: conversation.ai_autoreply_disabled ?? false,
      assignedAgentId: conversation.assigned_agent_id ?? null,
      override: conversation.ai_autoreply_override ?? false,
      supportMode,
      hasActiveMessageAutomations:
        !!automationsResult.data && automationsResult.data.length > 0,
    })
  } catch (err) {
    console.error(
      '[ai lockout] guard lookup failed, failing open (send allowed):',
      err,
    )
    return false
  }
}
