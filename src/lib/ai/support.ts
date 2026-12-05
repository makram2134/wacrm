import type { supabaseAdmin } from './admin-client'

/**
 * Support mode — the marker that lets Gemini hold a support chat.
 *
 * A contact is "in support mode" when it carries a tag named `Support`
 * (created in Settings → Fields & tags, applied by the "Button: Support"
 * automation when the customer taps Support in the welcome menu).
 *
 * Why a tag, and why it matters:
 *   - The account has active message-level automations, so the AI
 *     auto-reply normally stands down everywhere to avoid
 *     double-texting (see `dispatchInboundToAiReply`), and the Inbound
 *     Tag & Route automation assigns every thread to a human (which
 *     also mutes the bot). Both gates are lifted for support-mode
 *     contacts only, so Gemini can converse in the support chat while
 *     every other conversation behaves exactly as before.
 *   - The webhook likewise skips the content-level automation triggers
 *     (`new_message_received`, `keyword_match`) for support-mode
 *     contacts, so the keyword automations can't double-reply next to
 *     Gemini and the thread isn't re-assigned mid-chat. Interactive
 *     (button/list) triggers still fire, and relationship triggers
 *     still fire.
 *
 * Fail-open by design: any lookup error — or a missing tag — means
 * "not support", i.e. today's behaviour. The helper never throws, so
 * it can be called on the hot path of the webhook and the auto-reply
 * dispatcher without risking the 200 OK to Meta.
 *
 * Inert until used: until a tag named `Support` exists and is applied
 * to a contact, this always returns false and nothing changes.
 */
export const SUPPORT_TAG_NAME = 'Support'

type SupportDb = ReturnType<typeof supabaseAdmin>

export async function isSupportConversation(
  db: SupportDb,
  accountId: string,
  contactId: string,
): Promise<boolean> {
  try {
    const { data: tag, error: tagErr } = await db
      .from('tags')
      .select('id')
      .eq('account_id', accountId)
      .ilike('name', SUPPORT_TAG_NAME)
      .limit(1)
      .maybeSingle()
    if (tagErr || !tag) return false

    const { count, error: ctErr } = await db
      .from('contact_tags')
      .select('contact_id', { count: 'exact', head: true })
      .eq('contact_id', contactId)
      .eq('tag_id', tag.id)
    if (ctErr) return false
    return (count ?? 0) > 0
  } catch (err) {
    console.warn(
      '[ai support] support-mode check failed, treating as not support:',
      err,
    )
    return false
  }
}
