-- ============================================================
-- 080_ops_data_scale.sql
--
-- Ops, Data & Scale (Phase 6, data layer): ops settings
-- (business hours, auto-close, SLA) + append-only audit log,
-- manual service costs + Drive backup records, per-chat
-- scheduled messages, and multi-number inbox slots (config
-- only — no second number has been provided yet).
--
-- Prices are NEVER stored as the source of truth here — the
-- verified store price list (src/lib/store-prices.ts) is.
-- Costs are manual admin inputs; Drive backup records
-- not_configured attempts and never claims a backup happened.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- ============================================================
-- ============================================================
-- Phase 6 fragment A — Ops, Data & Scale (Worker A)
--
-- ops_settings: per-account ops config — business hours
-- (JSONB: enabled/start/end/timezone, default 09:00–21:00 PKT),
-- auto-close threshold in days (default 30), and the SLA
-- first-response target in minutes (default 60).
--
-- audit_log: append-only record of who did what (admin
-- actions) with timestamps. Append-only is enforced by RLS:
-- there are NO update/delete policies on this table.
--
-- conversations.archived_at: stamp set when auto-close closes
-- a chat (status -> 'closed'). Auto-close only ever closes
-- inactive chats; it never sends or reclassifies messages and
-- never touches payment-confirmation handling.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- Assembled by the coordinator into migration 080; do NOT include
-- the redeem_invitation guard here (coordinator adds it once).
-- ============================================================

-- --- ops_settings --------------------------------------------
CREATE TABLE IF NOT EXISTS public.ops_settings (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  business_hours JSONB NOT NULL DEFAULT
    '{"enabled":true,"start":"09:00","end":"21:00","timezone":"Asia/Karachi"}'::jsonb,
  auto_close_days INTEGER NOT NULL DEFAULT 30 CHECK (auto_close_days >= 1),
  first_response_minutes INTEGER NOT NULL DEFAULT 60 CHECK (first_response_minutes >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.ops_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ops_settings_select ON public.ops_settings;
CREATE POLICY ops_settings_select ON public.ops_settings
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS ops_settings_insert ON public.ops_settings;
CREATE POLICY ops_settings_insert ON public.ops_settings
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS ops_settings_update ON public.ops_settings;
CREATE POLICY ops_settings_update ON public.ops_settings
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS ops_settings_delete ON public.ops_settings;
CREATE POLICY ops_settings_delete ON public.ops_settings
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.ops_settings IS
  'Ops config per account: business hours (09:00-21:00 PKT default), auto-close threshold in days (default 30), SLA first-response target in minutes (default 60).';

-- --- audit_log -----------------------------------------------
CREATE TABLE IF NOT EXISTS public.audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  actor_id UUID,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id UUID,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_log_account_id
  ON public.audit_log(account_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_created_at
  ON public.audit_log(account_id, created_at DESC);

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS audit_log_select ON public.audit_log;
CREATE POLICY audit_log_select ON public.audit_log
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS audit_log_insert ON public.audit_log;
CREATE POLICY audit_log_insert ON public.audit_log
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

-- No UPDATE or DELETE policies: the audit log is append-only.

COMMENT ON TABLE public.audit_log IS
  'Append-only record of who did what (admin actions) with timestamps. No update/delete policies — rows are never changed or removed.';

-- --- conversations.archived_at --------------------------------
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_conversations_auto_close
  ON public.conversations(account_id, last_message_at)
  WHERE status IN ('open', 'pending');

COMMENT ON COLUMN public.conversations.archived_at IS
  'Stamped when auto-close closes an inactive chat (status -> closed). NULL for chats closed manually or still open.';
-- ============================================================
-- 080 (Phase 6 fragment B — Worker B: Ops, Data & Scale)
--
-- service_costs: MANUAL per-service cost per order (Rs), entered
-- by the admin in the profit report UI. There is NO automatic
-- cost source — no supplier API, no cost column on orders — so a
-- service without a row here reports profit as null, never a
-- guessed zero.
--
-- drive_backups: record of each Google Drive backup attempt —
-- when, what, status, drive_file_id (null unless a file was
-- actually uploaded). HONEST LIMIT: the app has no Drive
-- credential path (no Drive client, no googleapis dependency,
-- no GOOGLE_DRIVE_* env), so attempts record status
-- 'not_configured' and NEVER claim a backup happened until Drive
-- credentials are configured and an upload client is added.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- Assembled by the coordinator into migration 080; do NOT include
-- the redeem_invitation guard here (coordinator adds it once).
-- ============================================================

-- --- service_costs -------------------------------------------
CREATE TABLE IF NOT EXISTS public.service_costs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  service_name TEXT NOT NULL,
  cost_rs NUMERIC(12,2) NOT NULL CHECK (cost_rs >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, service_name)
);

CREATE INDEX IF NOT EXISTS idx_service_costs_account_id
  ON public.service_costs(account_id);

ALTER TABLE public.service_costs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS service_costs_select ON public.service_costs;
CREATE POLICY service_costs_select ON public.service_costs
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS service_costs_insert ON public.service_costs;
CREATE POLICY service_costs_insert ON public.service_costs
  FOR INSERT WITH CHECK (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS service_costs_update ON public.service_costs;
CREATE POLICY service_costs_update ON public.service_costs
  FOR UPDATE USING (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS service_costs_delete ON public.service_costs;
CREATE POLICY service_costs_delete ON public.service_costs
  FOR DELETE USING (is_account_member(account_id, 'admin'));

COMMENT ON TABLE public.service_costs IS
  'Manual per-service cost per order (Rs), entered by the admin. No automatic cost source exists — services without a row report profit as null.';

-- --- drive_backups -------------------------------------------
CREATE TABLE IF NOT EXISTS public.drive_backups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'not_configured'
    CHECK (status IN ('not_configured', 'pending', 'success', 'failed')),
  scope TEXT NOT NULL DEFAULT 'orders+contacts'
    CHECK (scope IN ('orders', 'contacts', 'orders+contacts')),
  drive_file_id TEXT,
  file_names TEXT[] NOT NULL DEFAULT '{}'::text[],
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_drive_backups_account_id
  ON public.drive_backups(account_id);
CREATE INDEX IF NOT EXISTS idx_drive_backups_created_at
  ON public.drive_backups(created_at DESC);

ALTER TABLE public.drive_backups ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS drive_backups_select ON public.drive_backups;
CREATE POLICY drive_backups_select ON public.drive_backups
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS drive_backups_insert ON public.drive_backups;
CREATE POLICY drive_backups_insert ON public.drive_backups
  FOR INSERT WITH CHECK (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS drive_backups_update ON public.drive_backups;
CREATE POLICY drive_backups_update ON public.drive_backups
  FOR UPDATE USING (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS drive_backups_delete ON public.drive_backups;
CREATE POLICY drive_backups_delete ON public.drive_backups
  FOR DELETE USING (is_account_member(account_id, 'admin'));

COMMENT ON TABLE public.drive_backups IS
  'Record of Google Drive backup attempts. drive_file_id is null unless a file was actually uploaded — not_configured attempts are recorded, never claimed as backups.';
-- ============================================================
-- Phase 6 fragment C (Worker C — Ops: affiliates, churn,
-- outbound webhooks, TV dashboard)
--
-- NO NEW TABLES. Every feature in this fragment is computed
-- from tables that already exist:
--
--   - Affiliates: an affiliate IS a Phase 1 referrer. The
--     `referrals` table (migration 074) already carries
--     referrer_contact_id, referred_contact_id, referral_code,
--     status and discount_rs, and `orders` already carries
--     contact_id + total_rs. A separate `affiliates` table
--     would duplicate that relationship and drift from it, so
--     none was created. The referral link is built in code
--     (src/lib/ops/affiliates.ts), not stored.
--   - Churn prediction: computed live from `contacts` +
--     `orders` (recency, frequency, trend). No table, no
--     stored scores — a stored score would go stale the moment
--     an order lands.
--   - Outbound webhooks / Zapier: reuses the existing
--     `webhook_endpoints` table (migration 028) and the
--     delivery machinery in src/lib/webhooks/. There is no
--     per-delivery log table; adding one (webhook_deliveries)
--     is a follow-up, not required for listing endpoints or
--     test-sending.
--   - TV dashboard: aggregation over `orders`,
--     `conversations` and `messages` for today. No table.
--
-- Prices are NEVER stored as the source of truth here — the
-- verified store price list (src/lib/store-prices.ts) is.
--
-- Idempotent — safe to re-run (nothing to create). Assembled
-- by the coordinator into the Phase 6 migration; do NOT
-- include the redeem_invitation guard here (coordinator adds
-- it once).
-- ============================================================

-- No DDL in this fragment (see header) — intentionally empty.
-- ============================================================
-- Phase 6 fragment D (Worker D — Ops: scheduling, order form,
-- multi-number)
--
-- scheduled_chat_messages: per-chat scheduled messages. An agent
-- schedules a text message in a specific chat for a later time;
-- the cron runner (GET /api/ops/scheduled-messages/run-due)
-- sends it inside the 24h customer-service window and leaves it
-- queued (still `draft`) outside the window — never free-form
-- text outside the window. Status `draft` = scheduled and
-- awaiting its time; `sent` / `cancelled` / `failed` are terminal
-- except that a draft is never reclassified by the payment guard
-- (see src/lib/ops/scheduled-messages.ts).
--
-- phone_numbers: registered WhatsApp number slots for the
-- multi-number inbox. CONFIG ONLY — registering a slot does not
-- verify with Meta and does not change which number sends. The
-- number the account already sends through lives in
-- whatsapp_config.phone_number_id and is NOT duplicated here.
-- No second number has been provided by the user, so in practice
-- this table starts EMPTY and the inbox shows one number.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- Assembled by the coordinator into migration 080; do NOT include
-- the redeem_invitation guard here (coordinator adds it once).
-- ============================================================

-- --- scheduled_chat_messages ---------------------------------
CREATE TABLE IF NOT EXISTS public.scheduled_chat_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK (char_length(body) > 0 AND char_length(body) <= 4096),
  scheduled_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'sent', 'cancelled', 'failed')),
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_scheduled_chat_messages_account_id
  ON public.scheduled_chat_messages(account_id);
CREATE INDEX IF NOT EXISTS idx_scheduled_chat_messages_conversation_id
  ON public.scheduled_chat_messages(conversation_id);
CREATE INDEX IF NOT EXISTS idx_scheduled_chat_messages_due
  ON public.scheduled_chat_messages(scheduled_at) WHERE status = 'draft';

ALTER TABLE public.scheduled_chat_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS scheduled_chat_messages_select ON public.scheduled_chat_messages;
CREATE POLICY scheduled_chat_messages_select ON public.scheduled_chat_messages
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS scheduled_chat_messages_insert ON public.scheduled_chat_messages;
CREATE POLICY scheduled_chat_messages_insert ON public.scheduled_chat_messages
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS scheduled_chat_messages_update ON public.scheduled_chat_messages;
CREATE POLICY scheduled_chat_messages_update ON public.scheduled_chat_messages
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS scheduled_chat_messages_delete ON public.scheduled_chat_messages;
CREATE POLICY scheduled_chat_messages_delete ON public.scheduled_chat_messages
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.scheduled_chat_messages IS
  'Per-chat scheduled messages: agent schedules text for a later time; the run-due cron sends inside the 24h window, queues (stays draft) outside it. Payment-confirmation bodies are never sent or reclassified.';

-- --- phone_numbers -------------------------------------------
CREATE TABLE IF NOT EXISTS public.phone_numbers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  phone_number_id TEXT NOT NULL,
  display_number TEXT,
  label TEXT NOT NULL DEFAULT '',
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('active', 'pending', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT phone_numbers_unique_per_account
    UNIQUE (account_id, phone_number_id)
);

CREATE INDEX IF NOT EXISTS idx_phone_numbers_account_id
  ON public.phone_numbers(account_id);

ALTER TABLE public.phone_numbers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS phone_numbers_select ON public.phone_numbers;
CREATE POLICY phone_numbers_select ON public.phone_numbers
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS phone_numbers_insert ON public.phone_numbers;
CREATE POLICY phone_numbers_insert ON public.phone_numbers
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS phone_numbers_update ON public.phone_numbers;
CREATE POLICY phone_numbers_update ON public.phone_numbers
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS phone_numbers_delete ON public.phone_numbers;
CREATE POLICY phone_numbers_delete ON public.phone_numbers
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.phone_numbers IS
  'Multi-number inbox slots (config only — registering does NOT verify with Meta). No second number has been provided yet; the sending number still lives in whatsapp_config.';
-- ============================================================
-- redeem_invitation guard: the new account-scoped tables hold
-- account data, so the guard must check them too — otherwise
-- redeeming an invitation would silently drop an account's
-- ops data with the cascade delete.
--
-- The function is redefined in full (same body as migration 078
-- plus the UNION ALL lines for ops_settings, audit_log,
-- service_costs, drive_backups, scheduled_chat_messages and
-- phone_numbers — every earlier line is preserved); nothing else
-- about it changes. Idempotent — safe to re-run
-- (CREATE OR REPLACE).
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
    UNION ALL SELECT 1 FROM sales_settings WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM bundles WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM promo_codes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM referrals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_objections WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_faq_entries WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM price_snapshots WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM payment_proofs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM payment_alerts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM refunds WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM payment_settings WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM wallet_balances WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM wallet_transactions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM installments WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM subscriptions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM group_orders WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM group_order_members WHERE group_order_id IN (
      SELECT id FROM group_orders WHERE account_id = v_old_account_id
    )
    UNION ALL SELECT 1 FROM lucky_draws WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM waitlist WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcast_segments WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM recurring_broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM channel_posts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM competitors WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM competitor_price_history WHERE competitor_id IN (SELECT id FROM competitors WHERE account_id = v_old_account_id)
    UNION ALL SELECT 1 FROM contact_custom_field_values WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM support_tickets WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM order_feedback WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM delivery_proofs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM experience_settings WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM voice_settings WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM appointments WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM order_drafts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM portal_tokens WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM urdu_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM angry_alerts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM voice_transcripts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM agent_shifts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM round_robin_state WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM internal_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM internal_note_mentions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM chat_transfers WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM shift_handovers WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quality_audits WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM approval_requests WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ops_settings WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM audit_log WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM service_costs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM drive_backups WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM scheduled_chat_messages WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM phone_numbers WHERE account_id = v_old_account_id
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
