-- ============================================================
-- 072_message_starred.sql
--
-- Starred messages (feature 11): one boolean per message, toggled
-- from the message hover/long-press toolbar (POST
-- /api/messages/[id]/star). The inbox thread fetches messages with
-- select("*"), so `is_starred` rides along with no query change.
--
-- No new table, so the redeem_invitation guard needs no update and
-- no RLS policy changes: `messages` is already account-scoped via
-- its conversation, and the star route verifies the message's
-- conversation belongs to the caller before writing.
--
-- The star route fails gracefully (503) when this column is absent,
-- so this migration can land after the code; the toggle starts
-- working once it is applied.
--
-- Idempotent — safe to re-run (IF NOT EXISTS).
-- ============================================================

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS is_starred BOOLEAN NOT NULL DEFAULT false;

-- Starred-first lookups per conversation (e.g. a future starred-only
-- filter); the plain conversation_id lookup already has its own index.
CREATE INDEX IF NOT EXISTS idx_messages_conversation_is_starred
  ON public.messages(conversation_id, is_starred);

COMMENT ON COLUMN public.messages.is_starred IS
  'Starred by an agent from the inbox message toolbar (feature 11). Toggled via POST /api/messages/[id]/star; added by migration 072.';
