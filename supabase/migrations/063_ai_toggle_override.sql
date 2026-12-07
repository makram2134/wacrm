-- ============================================================
-- 063_ai_toggle_override.sql
--
-- Per-chat AI ON/OFF toggle (inbox thread header) + removal of the
-- per-conversation auto-reply cap.
--
-- 1. `conversations.ai_autoreply_override` — the user explicitly
--    switched AI auto-reply ON for this conversation (inbox header
--    switch, or Resume AI). While set, the dispatcher lifts the two
--    gates that normally keep the bot quiet, exactly like Support
--    mode does (see `src/lib/ai/support.ts`):
--      - the account-wide stand-down when any active
--        `new_message_received` / `keyword_match` automation exists,
--      - the "a human owns this thread" assignment gate.
--    Toggling OFF (Take over) clears it again, and an [[HANDOFF]]
--    clears it too, so the pin can never outlive the human's decision
--    to stop the bot. Default false for every existing row: no
--    conversation changes behaviour until the user flips its switch.
--
-- 2. `bump_ai_reply_count(conversation_id, allow_assigned)` —
--    replaces `claim_ai_reply_slot` (migrations 029/053, left in
--    place for rollback safety) as the dispatcher's send-time guard.
--    The old function enforced the per-conversation reply cap
--    (`ai_reply_count < max_replies`); the cap is removed, so the new
--    function only increments the counter (kept for observability)
--    and refuses — returns false — when the bot was paused or the
--    thread was taken over between the eligibility check and the
--    send. `allow_assigned` mirrors the dispatcher's gate-lifting:
--    true for Support-mode and pinned-on chats, where an assignment
--    must not mute the bot. The dispatcher treats an RPC *error* as
--    fail-open (log + send anyway) so a not-yet-applied migration
--    can't silence auto-reply; only a clean `false` blocks the send.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / CREATE OR REPLACE).
-- ============================================================

ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS ai_autoreply_override boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.conversations.ai_autoreply_override IS
  'Per-chat AI toggle: the user explicitly switched AI auto-reply ON for this conversation. While true, the dispatcher lifts the automation stand-down and assignment gates (like Support mode). Cleared by Take over and by [[HANDOFF]]. Default false: existing conversations keep their current behaviour.';

CREATE OR REPLACE FUNCTION public.bump_ai_reply_count(
  conversation_id uuid,
  allow_assigned boolean
)
RETURNS boolean AS $$
  WITH bumped AS (
    UPDATE conversations
    SET ai_reply_count = ai_reply_count + 1
    WHERE id = conversation_id
      AND NOT ai_autoreply_disabled
      AND (assigned_agent_id IS NULL OR allow_assigned)
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM bumped);
$$ LANGUAGE sql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.bump_ai_reply_count(UUID, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bump_ai_reply_count(UUID, BOOLEAN) TO service_role;
