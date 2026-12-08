-- ============================================================
-- 070_follow_ups.sql
--
-- Auto follow-up (feature 3): one reminder per conversation when
-- a customer asks a price question and then goes quiet.
--
-- `follow_ups` — one row per scheduled reminder. A row is created
-- by GET /api/follow-ups/run-due (cron) when the latest customer
-- message in a conversation (last ~48h) is a price question, the
-- conversation has no order, AI is on for the chat, and the contact
-- is not blocked. `scheduled_for` = last customer message + 24h.
--
-- At due time the runner re-checks eligibility and then either
-- sends the reminder (inside the 24h customer-service window) or
-- marks the row `queued` — NEVER sends free-form text outside the
-- window, and NEVER fails silently. Only the hello_world template
-- is approved and it is useless as a reminder, so `queued` is the
-- expected common outcome until the owner approves a follow-up
-- template. A queued row can be sent manually from the dashboard
-- (POST /api/follow-ups/[id]/send) while the window is open, or
-- cancelled (POST /api/follow-ups/[id]/cancel).
--
-- Statuses: pending (scheduled, not yet due/processed), sent,
-- queued (due but window expired — awaiting a template or a manual
-- send inside a fresh window), skipped (ineligible at due time:
-- blocked / AI off / order placed since scheduling), cancelled.
--
-- One-reminder-per-7-days rule is enforced twice: the runner
-- checks for any sent/pending follow-up in the last 7 days before
-- scheduling, and the partial unique index below guarantees at
-- most one `pending` row per conversation even under concurrent
-- cron ticks.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- ============================================================

CREATE TABLE IF NOT EXISTS public.follow_ups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  service_name TEXT,
  trigger_message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
  scheduled_for TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'queued', 'skipped', 'cancelled')),
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One pending reminder per conversation (the 7-day rule's hard
-- backstop; the runner also checks sent rows from the last 7 days).
CREATE UNIQUE INDEX IF NOT EXISTS idx_follow_ups_one_pending_per_conversation
  ON public.follow_ups(conversation_id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_follow_ups_status_scheduled_for
  ON public.follow_ups(status, scheduled_for);

CREATE INDEX IF NOT EXISTS idx_follow_ups_account_id
  ON public.follow_ups(account_id);
CREATE INDEX IF NOT EXISTS idx_follow_ups_conversation_id
  ON public.follow_ups(conversation_id);
CREATE INDEX IF NOT EXISTS idx_follow_ups_contact_id
  ON public.follow_ups(contact_id);

ALTER TABLE public.follow_ups ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS follow_ups_select ON public.follow_ups;
CREATE POLICY follow_ups_select ON public.follow_ups
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS follow_ups_insert ON public.follow_ups;
CREATE POLICY follow_ups_insert ON public.follow_ups
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS follow_ups_update ON public.follow_ups;
CREATE POLICY follow_ups_update ON public.follow_ups
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS follow_ups_delete ON public.follow_ups;
CREATE POLICY follow_ups_delete ON public.follow_ups
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.follow_ups IS
  'Auto follow-up reminders (feature 3). One pending row per conversation; scheduled_for = last customer price-question message + 24h. Due rows are sent only inside the 24h WhatsApp customer-service window, otherwise marked queued — never sent outside the window, never failed silently.';

-- ============================================================
-- redeem_invitation guard: the new account-scoped table holds
-- account data, so the guard must check it too — otherwise
-- redeeming an invitation would silently drop an account's
-- follow-ups with the cascade delete.
--
-- The function is redefined in full (same body as migration 069
-- plus the one UNION ALL line for follow_ups — the orders line from
-- 069 is preserved); nothing else about it changes.
-- Idempotent — safe to re-run (CREATE OR REPLACE).
-- ============================================================

CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_other_members BOOLEAN;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  SELECT p.account_id, a.owner_user_id
  INTO v_old_account_id, v_old_account_owner
  FROM profiles p
  JOIN accounts a ON a.id = p.account_id
  WHERE p.user_id = v_caller_id
  FOR UPDATE OF p, a;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) INTO v_has_other_members;

  IF v_has_other_members THEN
    RAISE EXCEPTION 'Your account has other members; remove them or transfer ownership before joining another account'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_pending_executions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flow_runs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM notifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_chunks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_usage_log WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM device_tokens WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM spam_keywords WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM spam_events WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM orders WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM follow_ups WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;

ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated;
