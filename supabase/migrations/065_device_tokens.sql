-- ============================================================
-- 065_device_tokens.sql
--
-- Device tokens for FCM push notifications (WA CRM Inbox Android app).
--
-- One row per (account, token): the Android app registers its FCM
-- token after sign-in (POST /api/push/register); the WhatsApp
-- webhook sends a data-only push to every token of the account when
-- a new customer message arrives (src/lib/push/send-push.ts).
-- Stale tokens are pruned by the sender when FCM reports them
-- invalid, so the table stays clean without any cleanup job.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- ============================================================

CREATE TABLE IF NOT EXISTS public.device_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'android',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, token)
);

CREATE INDEX IF NOT EXISTS idx_device_tokens_account_id
  ON public.device_tokens(account_id);

ALTER TABLE public.device_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS device_tokens_select ON public.device_tokens;
CREATE POLICY device_tokens_select ON public.device_tokens
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS device_tokens_insert ON public.device_tokens;
CREATE POLICY device_tokens_insert ON public.device_tokens
  FOR INSERT WITH CHECK (is_account_member(account_id));

DROP POLICY IF EXISTS device_tokens_update ON public.device_tokens;
CREATE POLICY device_tokens_update ON public.device_tokens
  FOR UPDATE USING (is_account_member(account_id));

DROP POLICY IF EXISTS device_tokens_delete ON public.device_tokens;
CREATE POLICY device_tokens_delete ON public.device_tokens
  FOR DELETE USING (is_account_member(account_id));

COMMENT ON TABLE public.device_tokens IS
  'FCM device tokens for push notifications. Registered by the WA CRM Inbox Android app (POST /api/push/register); read by the WhatsApp webhook to push new-message alerts. One row per (account, token).';
