-- ============================================================
-- 068_spam_block.sql
--
-- Spam auto-block (feature 7): configurable abusive-keyword list
-- with a warn-then-block ladder.
--
-- `spam_keywords` — one row per (account, keyword). Active rows are
-- the account's blocklist; an account with no active rows falls back
-- to the conservative built-in defaults in src/lib/moderation/spam.ts
-- (DEFAULT_SPAM_KEYWORDS). Managed via /api/moderation/keywords.
--
-- `spam_events` — one row per (account, contact). Tracks the ladder:
-- offence 1 records `warned_at` (one warning message sent, never
-- repeated); offence 2+ records `blocked_at` once Meta actually
-- blocks the user. `offence_count` keeps counting past 2 so a
-- refused block (Meta 24h rule) retries the block on the next
-- offence instead of re-warning.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- ============================================================

CREATE TABLE IF NOT EXISTS public.spam_keywords (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  keyword TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, keyword)
);

CREATE INDEX IF NOT EXISTS idx_spam_keywords_account_id
  ON public.spam_keywords(account_id);

CREATE TABLE IF NOT EXISTS public.spam_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  offence_count INTEGER NOT NULL DEFAULT 0,
  warned_at TIMESTAMPTZ,
  blocked_at TIMESTAMPTZ,
  matched_keyword TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, contact_id)
);

CREATE INDEX IF NOT EXISTS idx_spam_events_account_id
  ON public.spam_events(account_id);
CREATE INDEX IF NOT EXISTS idx_spam_events_contact_id
  ON public.spam_events(contact_id);

ALTER TABLE public.spam_keywords ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.spam_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS spam_keywords_select ON public.spam_keywords;
CREATE POLICY spam_keywords_select ON public.spam_keywords
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS spam_keywords_insert ON public.spam_keywords;
CREATE POLICY spam_keywords_insert ON public.spam_keywords
  FOR INSERT WITH CHECK (is_account_member(account_id));

DROP POLICY IF EXISTS spam_keywords_update ON public.spam_keywords;
CREATE POLICY spam_keywords_update ON public.spam_keywords
  FOR UPDATE USING (is_account_member(account_id));

DROP POLICY IF EXISTS spam_keywords_delete ON public.spam_keywords;
CREATE POLICY spam_keywords_delete ON public.spam_keywords
  FOR DELETE USING (is_account_member(account_id));

DROP POLICY IF EXISTS spam_events_select ON public.spam_events;
CREATE POLICY spam_events_select ON public.spam_events
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS spam_events_insert ON public.spam_events;
CREATE POLICY spam_events_insert ON public.spam_events
  FOR INSERT WITH CHECK (is_account_member(account_id));

DROP POLICY IF EXISTS spam_events_update ON public.spam_events;
CREATE POLICY spam_events_update ON public.spam_events
  FOR UPDATE USING (is_account_member(account_id));

DROP POLICY IF EXISTS spam_events_delete ON public.spam_events;
CREATE POLICY spam_events_delete ON public.spam_events
  FOR DELETE USING (is_account_member(account_id));

COMMENT ON TABLE public.spam_keywords IS
  'Per-account abusive-keyword blocklist for spam auto-block. Active rows override the conservative built-in defaults in src/lib/moderation/spam.ts; managed via /api/moderation/keywords.';
COMMENT ON TABLE public.spam_events IS
  'Spam ladder state, one row per (account, contact). Offence 1 = one warning (warned_at); offence 2+ = Meta block (blocked_at). The local contacts.is_blocked flag is only set after a real Meta block.';

-- ============================================================
-- redeem_invitation guard: the two new account-scoped tables hold
-- account data, so the guard must check them too — otherwise
-- redeeming an invitation would silently drop an account's spam
-- blocklist and ladder state with the cascade delete.
--
-- The function is redefined in full (same body as migration 066
-- plus the two UNION ALL lines); nothing else about it changes.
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
