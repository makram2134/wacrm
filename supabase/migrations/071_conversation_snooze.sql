-- ============================================================
-- 071_conversation_snooze.sql
--
-- Per-conversation snooze (feature 9): a snoozed chat hides from
-- the main conversation list until `snooze_until`, then reappears.
--
-- `conversations.snooze_until` — TIMESTAMPTZ, NULL means not
-- snoozed. Set/cleared by POST /api/conversations/[id]/snooze
-- (agent role, account-scoped); the inbox reads it through a
-- separate fail-open select, so the list keeps working when this
-- column does not exist yet (see
-- src/components/inbox/conversation-list.tsx).
--
-- Snooze options (src/lib/conversations/snooze.ts):
--   1h / 3h            — now + 1 / 3 hours
--   tomorrow           — tomorrow 09:00 Asia/Karachi (04:00 UTC;
--                        PKT is UTC+5 with no DST)
--
-- Idempotent — safe to re-run (IF NOT EXISTS).
-- ============================================================

ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS snooze_until TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_conversations_snooze_until
  ON public.conversations(snooze_until);

COMMENT ON COLUMN public.conversations.snooze_until IS
  'Snooze deadline (feature 9). NULL = not snoozed. While snooze_until is in the future the chat hides from the main inbox list; once it passes, the chat reappears. Set/cleared by POST /api/conversations/[id]/snooze.';
