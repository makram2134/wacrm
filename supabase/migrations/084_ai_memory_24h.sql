-- ============================================================
-- 084_ai_memory_24h.sql
--
-- AI 24-hour per-chat memory (Part 1 of the
-- "AI memory 24h + voice listen + owner lockout when AI is on"
-- job, 2026-12-09, Worker A).
--
-- conversation_memories: one row per conversation — a compact,
-- rule-based summary of what this customer already told the AI
-- (intent, service / quantity / price already discussed, open
-- questions, preferred language, past-deals snapshot). The
-- auto-reply loads it by conversation_id only and injects it
-- into the system prompt, so the model stops re-asking
-- "kya chahiye" for details the customer already gave.
--
-- Lifetime: expires_at = last activity + 24h. The loader treats
-- an expired row as missing (returns null) — no cleanup job
-- deletes rows; expiry is enforced on read. The updater
-- (src/lib/ai/conversation-memory.ts) refreshes the row after
-- each AI auto-reply from the already-loaded turns + orders —
-- rule-based extraction only, NO second LLM call per reply.
--
-- Past deals come from the orders table (delivered rows, see
-- loadCustomerPastOrders in src/lib/orders/tracking.ts); the
-- orders table has no delivered_at column, so updated_at is
-- used as the delivery timestamp.
--
-- redeem_invitation guard redefined in full: the 082 baseline
-- (94 tables / 93 UNION ALL) plus conversation_memories =
-- 95 tables / 94 UNION ALL. Every earlier UNION line is
-- preserved verbatim (copied from 082).
--
-- Also adds conversation_voice_settings.resolved_voice (Part 4,
-- voice lock — merged by the coordinator from Worker B's DDL):
-- the locked TTS voice for a conversation, set on the first
-- voice reply and reused for every later one. No new table, so
-- the guard count is unchanged by it.
--
-- Prices are NEVER stored as the source of truth here — the
-- verified store price list (src/lib/store-prices.ts) is.
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- NOT APPLIED by this worker — file written only, for the
-- coordinator to apply.
-- ============================================================

-- --- conversation_memories -----------------------------------
CREATE TABLE IF NOT EXISTS public.conversation_memories (
  conversation_id UUID PRIMARY KEY REFERENCES public.conversations(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  -- Structured summary: customer intent; details already given
  -- (service, quantity, price discussed); open questions;
  -- preferred language; past-deals snapshot. Plain text lines,
  -- rendered verbatim into the AI system prompt.
  summary TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Last activity + 24h. The loader ignores rows where
  -- expires_at <= now; nothing deletes them.
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '24 hours')
);

CREATE INDEX IF NOT EXISTS conversation_memories_account_id_idx
  ON public.conversation_memories (account_id);
CREATE INDEX IF NOT EXISTS conversation_memories_expires_at_idx
  ON public.conversation_memories (expires_at);

ALTER TABLE public.conversation_memories ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS conversation_memories_select ON public.conversation_memories;
CREATE POLICY conversation_memories_select ON public.conversation_memories
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS conversation_memories_insert ON public.conversation_memories;
CREATE POLICY conversation_memories_insert ON public.conversation_memories
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS conversation_memories_update ON public.conversation_memories;
CREATE POLICY conversation_memories_update ON public.conversation_memories
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS conversation_memories_delete ON public.conversation_memories;
CREATE POLICY conversation_memories_delete ON public.conversation_memories
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.conversation_memories IS
  'Per-chat AI memory (24h): compact summary of what the customer already told us — intent, service/quantity/price discussed, open questions, preferred language, past deals. Expires 24h after last activity; the loader treats expired rows as missing.';

COMMENT ON COLUMN public.conversation_memories.expires_at IS
  'Last activity + 24 hours. Read-side expiry only — no cleanup job deletes rows.';

-- --- conversation_voice_settings.resolved_voice ---------------
-- Part 4 (voice lock): per-conversation locked TTS voice. NULL = no voice
-- locked yet (resolves fresh on the next voice reply). The lock is on
-- the RESOLVED voice, not the mode: male -> Fenrir, female -> Aoede,
-- random -> the single roll, automatic/voice_only -> the account
-- default voice at first voice reply. Cleared when the owner changes
-- the chat's voice mode (see saveChatVoiceMode in
-- src/lib/ai/voice-mode.ts). Code tolerates the column being absent
-- (fail-open: behaves as before the lock).
ALTER TABLE public.conversation_voice_settings
  ADD COLUMN IF NOT EXISTS resolved_voice TEXT;

COMMENT ON COLUMN public.conversation_voice_settings.resolved_voice IS
  'Locked Gemini TTS voice for this conversation (e.g. Fenrir / Aoede). Set on the first voice reply and reused for every later voice reply; cleared when the voice mode changes.';

-- ============================================================
-- redeem_invitation guard: redefined in full (082 baseline of
-- 94 tables / 93 UNION ALL + conversation_memories = 95 tables
-- / 94 UNION ALL). Every earlier UNION line is preserved
-- verbatim from 082.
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
