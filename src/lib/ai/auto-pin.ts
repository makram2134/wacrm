import type { SupabaseClient } from '@supabase/supabase-js'
import { loadAiConfig } from './config'
import { aiAutoreplyOnUpdate } from './autoreply-transitions'

/**
 * Auto-ON chatbot for new contacts (2026-12-08).
 *
 * When a contact messages for the very first time ever, the bot pins
 * AI ON for that chat — the same field writes as flipping the per-chat
 * switch by hand (`aiAutoreplyOnUpdate`) — so it answers the first
 * message and keeps answering while the conversation is active. There
 * is no time limit to enforce: the per-conversation reply cap was
 * removed 2026-12-07, so a pinned-on chat already replies to every
 * inbound, for as long as messages keep coming, until the user takes
 * over. The pin is what the webhook's AI dispatch needs; the duration
 * is already unbounded.
 *
 * Guards, in order:
 *   - AI must actually be on for the account (config exists, master
 *     switch on, auto-reply enabled) — otherwise the bot couldn't
 *     reply anyway and pinning would only mislabel the chat.
 *   - The account-level master switch `auto_pin_new_contacts`
 *     (migration 064, default ON) must be on.
 *   - A thread the user explicitly paused (`ai_autoreply_disabled`)
 *     is never re-pinned — a Take over / handoff decision stands.
 *
 * Everything is best-effort and fail-closed on the pin (false), so a
 * DB error or a not-yet-applied migration 064 just means today's
 * behaviour (no auto-pin) — never a crash, never a silent kill of
 * the webhook. The master-switch read alone is fail-OPEN to true
 * (the ordered default): a missing column must not switch auto-ON
 * off by accident before the migration lands.
 */
export async function isAutoPinNewContactsEnabled(
  db: SupabaseClient,
  accountId: string,
): Promise<boolean> {
  try {
    const { data, error } = await db
      .from('ai_configs')
      .select('auto_pin_new_contacts')
      .eq('account_id', accountId)
      .maybeSingle()
    if (error || !data) return true
    return data.auto_pin_new_contacts !== false
  } catch {
    return true
  }
}

/**
 * Pin AI ON for one conversation, for a contact's first-ever inbound
 * message. Returns true when the chat is pinned-on afterwards — that
 * includes a chat that was already pinned (a manual pin, or an
 * outbound-first thread the user pinned before the contact replied),
 * so callers can treat "pinned" as the single condition for letting
 * the bot answer the first message even though the Welcome Flow
 * consumed it.
 *
 * One conditional UPDATE does the work: it matches only when the
 * thread is not paused (`ai_autoreply_disabled = false`), so a
 * Take over is respected without a separate read, and it is a no-op
 * (same values) on an already-pinned chat. A matched row means
 * pinned; no matched row means paused (or a missing row / error) and
 * the caller leaves the chat alone.
 */
export async function maybeAutoPinAiForNewContact(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
): Promise<boolean> {
  try {
    let config
    try {
      config = await loadAiConfig(db, accountId)
    } catch (err) {
      // A corrupt/undecryptable key must not take down the webhook.
      console.warn(
        '[ai auto-pin] loadAiConfig failed, skipping auto-pin:',
        err,
      )
      return false
    }
    if (!config || !config.isActive || !config.autoReplyEnabled) return false
    if (!(await isAutoPinNewContactsEnabled(db, accountId))) return false

    const { data, error } = await db
      .from('conversations')
      .update(aiAutoreplyOnUpdate())
      .eq('account_id', accountId)
      .eq('id', conversationId)
      .eq('ai_autoreply_disabled', false)
      .select('id')
    if (error) {
      console.warn('[ai auto-pin] pin update failed:', error)
      return false
    }
    return (data?.length ?? 0) > 0
  } catch (err) {
    console.warn('[ai auto-pin] auto-pin failed:', err)
    return false
  }
}
