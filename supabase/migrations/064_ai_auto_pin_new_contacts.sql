-- ============================================================
-- 064_ai_auto_pin_new_contacts.sql
--
-- Auto-ON chatbot for new contacts (2026-12-08).
--
-- `ai_configs.auto_pin_new_contacts` — account-level master switch
-- for automatically pinning AI ON when a contact messages for the
-- very first time ever. Default true: the user ordered auto-ON.
-- When false, new chats behave exactly as today (no auto-pin).
--
-- Read best-effort by `src/lib/ai/auto-pin.ts` (fail-open to true),
-- so a deployment that lands before this migration is applied keeps
-- working — the switch simply can't be turned off until then. The
-- GET/POST /api/ai/config handlers likewise read/write the flag
-- through a separate best-effort query, never through the fixed
-- column list in `loadAiConfig`, so a missing column can never
-- break the AI settings page or the dispatcher.
--
-- Idempotent — safe to re-run (IF NOT EXISTS).
-- ============================================================

ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS auto_pin_new_contacts boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN public.ai_configs.auto_pin_new_contacts IS
  'Master switch for auto-ON: when true, a contact''s first-ever inbound message pins AI auto-reply ON for that chat (same flags as flipping the per-chat switch by hand). When false, new chats are left for a human. Default true.';
