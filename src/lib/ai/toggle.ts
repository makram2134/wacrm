/**
 * Per-chat AI toggle — the effective ON/OFF state shown by the inbox
 * thread-header switch.
 *
 * The switch does not show the raw `ai_autoreply_disabled` flag: that
 * flag alone can't tell the user whether the bot will actually answer
 * the next message. In an account with active message-level
 * automations the dispatcher stands down everywhere (see
 * `dispatchInboundToAiReply`), so a merely-unpaused chat is
 * effectively OFF there. The switch shows the *effective* state —
 * will the bot reply to the next inbound in this conversation? — so
 * the user can see at a glance which chats have AI on:
 *
 *   - account auto-reply off, or the bot paused here (Take over /
 *     [[HANDOFF]] in a non-pinned chat) → OFF, always. A pinned-on
 *     chat never pauses on [[HANDOFF]] (see `auto-reply.ts`), so the
 *     pin holds there until the user takes over.
 *   - pinned on (`ai_autoreply_override`, set by the switch itself or
 *     Resume AI) or a Support-mode chat → ON: the dispatcher lifts
 *     the automation stand-down and assignment gates there, so the
 *     bot answers even with automations active or a human assigned.
 *   - otherwise → ON only when no human owns the thread AND no
 *     active message-level automation would stand the bot down.
 *
 * Flipping the switch writes the two persisted flags
 * (`ai_autoreply_disabled` + `ai_autoreply_override`) through
 * POST /api/ai/autoreply/[conversationId]; this helper only resolves
 * what the switch should display for a given row.
 */
export interface AiToggleStateInput {
  /** Account-level auto-reply master switch (from /api/ai/config). */
  accountAutoReplyOn: boolean
  /** `conversations.ai_autoreply_disabled` — bot paused on this thread. */
  disabled: boolean
  /** `conversations.assigned_agent_id` — a human owner. */
  assignedAgentId: string | null | undefined
  /** `conversations.ai_autoreply_override` — user pinned AI on here. */
  override: boolean
  /** The contact carries the Support tag (support-mode chat). */
  supportMode: boolean
  /** Any active `new_message_received` / `keyword_match` automation. */
  hasActiveMessageAutomations: boolean
}

export function isAiToggleOn(input: AiToggleStateInput): boolean {
  const {
    accountAutoReplyOn,
    disabled,
    assignedAgentId,
    override,
    supportMode,
    hasActiveMessageAutomations,
  } = input
  if (!accountAutoReplyOn || disabled) return false
  // Pinned-on and Support-mode chats answer even with automations
  // active or a human assigned — both gates are lifted there.
  if (override || supportMode) return true
  if (assignedAgentId) return false
  return !hasActiveMessageAutomations
}
