-- ============================================================
-- 085_elevenlabs_tts.sql
--
-- ElevenLabsOfficial TTS (elevenlabsofficial.com) integration
-- (2026-12-09, Worker B).
--
-- elevenlabs_settings: one row per account — the API key, stored
-- AES-256-GCM-encrypted with ENCRYPTION_KEY (same pattern as
-- ai_configs / ai_api_keys), plus an optional per-account base URL.
-- The server env var ELEVENLABSOFFICIAL_API_KEY takes priority over
-- this row when set (see src/lib/elevenlabs/config.ts). The key
-- value is NEVER returned by any API route — only `configured` and
-- `updated_at`.
--
-- elevenlabs_voices: the voice registry — the male/female voice
-- models the user names later, one row per (account, gender,
-- voice_id). Voice IDs are stored byte-for-byte, exactly as the
-- provider returns them (the spec: send the voice_id unchanged).
-- Until the user names the models this table is EMPTY and every
-- voice reply falls back to Gemini.
--
-- elevenlabs_tts_jobs: async TTS jobs (Worker C persists tasks
-- here) — one row per provider task_id, polled until completed /
-- failed. audio_url is the CHAT-MEDIA Ogg/Opus voice-note URL
-- once the poll that observes 'completed' converts the
-- provider's MP3 (see src/app/api/elevenlabs/tts/[taskId]/route.ts)
-- — never the provider's MP3 URL. credits_left is the provider's
-- last reported value, stored as text because the provider
-- returns it untyped (credits_left may be a number or a string).
-- input_hash is the SHA-256 hex of the exact input text, the
-- dedup identity (same-length different texts must not collide).
-- error holds the specific failure message for a failed job, so a
-- re-poll can report it instead of a generic failure.
--
-- redeem_invitation guard redefined in full: the 084 baseline
-- (95 tables / 94 UNION ALL) plus elevenlabs_settings,
-- elevenlabs_voices, elevenlabs_tts_jobs = 98 tables / 97 UNION ALL.
-- Every earlier UNION line is preserved verbatim (copied from 084).
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- NOT APPLIED by this worker — file written only, for the
-- coordinator to apply.
-- ============================================================

-- --- elevenlabs_settings -------------------------------------
CREATE TABLE IF NOT EXISTS public.elevenlabs_settings (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  -- AES-256-GCM ciphertext of the ElevenLabsOfficial API key
  -- (encrypt() in src/lib/whatsapp/encryption). NULL = no key saved
  -- in the app (env var may still provide one); never plaintext.
  api_key_encrypted TEXT,
  -- Per-account base URL override; NULL = the default
  -- https://elevenlabsofficial.com.
  base_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.elevenlabs_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS elevenlabs_settings_select ON public.elevenlabs_settings;
CREATE POLICY elevenlabs_settings_select ON public.elevenlabs_settings
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS elevenlabs_settings_insert ON public.elevenlabs_settings;
CREATE POLICY elevenlabs_settings_insert ON public.elevenlabs_settings
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS elevenlabs_settings_update ON public.elevenlabs_settings;
CREATE POLICY elevenlabs_settings_update ON public.elevenlabs_settings
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS elevenlabs_settings_delete ON public.elevenlabs_settings;
CREATE POLICY elevenlabs_settings_delete ON public.elevenlabs_settings
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.elevenlabs_settings IS
  'ElevenLabsOfficial TTS settings: encrypted API key + optional base URL override per account. Env var ELEVENLABSOFFICIAL_API_KEY takes priority when set.';

-- --- elevenlabs_voices ---------------------------------------
CREATE TABLE IF NOT EXISTS public.elevenlabs_voices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  gender TEXT NOT NULL CHECK (gender IN ('male', 'female')),
  -- Provider voice_id, stored byte-for-byte exactly as returned by
  -- /v1/voices or /v1/library. Never trimmed or rebuilt.
  voice_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  label TEXT,
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, gender, voice_id)
);

CREATE INDEX IF NOT EXISTS elevenlabs_voices_account_gender_idx
  ON public.elevenlabs_voices (account_id, gender, is_default);

ALTER TABLE public.elevenlabs_voices ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS elevenlabs_voices_select ON public.elevenlabs_voices;
CREATE POLICY elevenlabs_voices_select ON public.elevenlabs_voices
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS elevenlabs_voices_insert ON public.elevenlabs_voices;
CREATE POLICY elevenlabs_voices_insert ON public.elevenlabs_voices
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS elevenlabs_voices_update ON public.elevenlabs_voices;
CREATE POLICY elevenlabs_voices_update ON public.elevenlabs_voices
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS elevenlabs_voices_delete ON public.elevenlabs_voices;
CREATE POLICY elevenlabs_voices_delete ON public.elevenlabs_voices
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.elevenlabs_voices IS
  'ElevenLabs voice registry: the male/female voice models for TTS voice replies, one row per (account, gender, voice_id). Empty until the user names the models; empty means fall back to Gemini.';

-- --- elevenlabs_tts_jobs -------------------------------------
CREATE TABLE IF NOT EXISTS public.elevenlabs_tts_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id UUID,
  -- Provider task_id (from async /v1/tts). Unique: one row per job.
  task_id TEXT NOT NULL UNIQUE,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'processing',
  audio_url TEXT,
  -- Provider credits_left, stored as text (the provider returns it
  -- untyped — number or string).
  credits_left TEXT,
  input_chars INTEGER NOT NULL DEFAULT 0,
  -- SHA-256 hex of the exact input text — the dedup identity for
  -- findRecentProcessingJob (same-length different texts must not
  -- collide). NULL only for rows written before this column
  -- existed; the migration is not applied yet, so no such rows
  -- can exist.
  input_hash TEXT,
  -- Specific failure message for a failed job (upstream error, or
  -- 'audio conversion failed' when the MP3 -> Ogg/Opus step
  -- fails). NULL while processing / completed.
  error TEXT,
  voice_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS elevenlabs_tts_jobs_account_created_idx
  ON public.elevenlabs_tts_jobs (account_id, created_at);

ALTER TABLE public.elevenlabs_tts_jobs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS elevenlabs_tts_jobs_select ON public.elevenlabs_tts_jobs;
CREATE POLICY elevenlabs_tts_jobs_select ON public.elevenlabs_tts_jobs
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS elevenlabs_tts_jobs_insert ON public.elevenlabs_tts_jobs;
CREATE POLICY elevenlabs_tts_jobs_insert ON public.elevenlabs_tts_jobs
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS elevenlabs_tts_jobs_update ON public.elevenlabs_tts_jobs;
CREATE POLICY elevenlabs_tts_jobs_update ON public.elevenlabs_tts_jobs
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS elevenlabs_tts_jobs_delete ON public.elevenlabs_tts_jobs;
CREATE POLICY elevenlabs_tts_jobs_delete ON public.elevenlabs_tts_jobs
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.elevenlabs_tts_jobs IS
  'Async ElevenLabs TTS jobs: one row per provider task_id, polled until completed / failed.';

-- ============================================================
-- redeem_invitation guard: redefined in full (084 baseline of
-- 95 tables / 94 UNION ALL + elevenlabs_settings,
-- elevenlabs_voices, elevenlabs_tts_jobs = 98 tables / 97 UNION ALL).
-- Every earlier UNION line is preserved verbatim from 084.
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
    UNION ALL SELECT 1 FROM service_proofs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deal_descriptions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_head_instructions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_managers WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_agents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversation_voice_settings WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM bulk_campaigns WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM bulk_message_opt_outs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM marketing_deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM marketing_deal_distributions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM marketing_deal_distribution_recipients WHERE distribution_id IN (
      SELECT id FROM marketing_deal_distributions WHERE account_id = v_old_account_id
    )
    UNION ALL SELECT 1 FROM marketing_deal_settings WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM smm_settings WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM manual_orders WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM smm_status_checks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversation_memories WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM elevenlabs_settings WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM elevenlabs_voices WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM elevenlabs_tts_jobs WHERE account_id = v_old_account_id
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
