import { isAiToggleOn, type AiToggleStateInput } from './toggle'
import { SUPPORT_TAG_NAME } from './support'

/**
 * The conversation-list AI status indicator — the same effective state
 * the inbox thread-header switch shows, so the two can never disagree
 * (see `src/lib/ai/toggle.ts`).
 *
 *   'ai'       → the bot will answer the next inbound here.
 *   'handover' → the bot will not answer (paused, owned by a human, or
 *                stood down by active message automations).
 *   'hidden'   → account-level auto-reply is off (or its status hasn't
 *                loaded yet): the header switch renders nothing there
 *                either, so the list shows nothing instead of a row of
 *                misleading "Handover" labels.
 */
export type AiListStatus = 'ai' | 'handover' | 'hidden'

export function resolveAiListStatus(
  accountStatus: {
    autoReplyOn: boolean
    hasActiveMessageAutomations: boolean
  } | null,
  row: Omit<AiToggleStateInput, 'accountAutoReplyOn' | 'hasActiveMessageAutomations'>,
): AiListStatus {
  if (!accountStatus || !accountStatus.autoReplyOn) return 'hidden'
  return isAiToggleOn({
    accountAutoReplyOn: accountStatus.autoReplyOn,
    hasActiveMessageAutomations: accountStatus.hasActiveMessageAutomations,
    ...row,
  })
    ? 'ai'
    : 'handover'
}

/**
 * Whether a contact is in Support mode, from the tags already embedded
 * in the conversation list row — no extra query. The Support tag is
 * matched case-insensitively, the same way the server-side check does
 * (`ilike` in `src/lib/ai/support.ts`).
 */
export function isSupportContact(
  tags: Array<{ name?: string | null }> | null | undefined,
): boolean {
  if (!tags) return false
  return tags.some(
    (t) => t?.name?.toLowerCase() === SUPPORT_TAG_NAME.toLowerCase(),
  )
}
