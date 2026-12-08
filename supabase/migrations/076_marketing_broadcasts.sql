-- ============================================================
-- 076_marketing_broadcasts.sql
--
-- Marketing & Broadcasts (Phase 3, data layer): broadcast
-- segments, recurring broadcasts, WhatsApp Channel posts,
-- competitor price watch, and ad-attribution columns on
-- conversations.
--
-- Prices are NEVER stored as the source of truth here — the
-- verified store price list (src/lib/store-prices.ts) is.
-- Competitor prices are observations of PUBLIC pages only, always
-- stored with their source URL; nothing is scraped behind a login.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- ============================================================

-- --- broadcast_segments --------------------------------------
-- Named customer segments for broadcasts. `rules` is an array of
-- {kind, ...params} evaluated by src/lib/marketing/segments.ts:
--   all                  — every contact in the account
--   service_buyers       — {service_name} bought the service (orders)
--   inactive_days        — {days} no inbound message in that long
--   tag                  — {tag_id} contact has the tag
--   has_orders           — {min_orders} at least N orders placed
--   no_orders            — never placed an order
-- Rules combine with AND. An empty rules array means `all`.
CREATE TABLE IF NOT EXISTS public.broadcast_segments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  rules JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_broadcast_segments_account_id
  ON public.broadcast_segments(account_id);

ALTER TABLE public.broadcast_segments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS broadcast_segments_select ON public.broadcast_segments;
CREATE POLICY broadcast_segments_select ON public.broadcast_segments
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS broadcast_segments_insert ON public.broadcast_segments;
CREATE POLICY broadcast_segments_insert ON public.broadcast_segments
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS broadcast_segments_update ON public.broadcast_segments;
CREATE POLICY broadcast_segments_update ON public.broadcast_segments
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS broadcast_segments_delete ON public.broadcast_segments;
CREATE POLICY broadcast_segments_delete ON public.broadcast_segments
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.broadcast_segments IS
  'Marketing & Broadcasts: named customer segments (rules JSONB, AND-combined). A broadcast can target a segment instead of raw tags/CSV; the runner resolves it to contacts at send time.';

-- --- recurring_broadcasts -------------------------------------
-- Admin-configured recurring offers (e.g. every Friday at 18:00).
-- The broadcasts run-due cron turns each due row into a real
-- `broadcasts` row (status scheduled, scheduled_at = now) and
-- advances next_run_at — no new cron endpoint is needed.
-- `segment_id` wins over `audience_filter` when both are set.
-- Template sends still require an APPROVED template; a recurring
-- row pointing at a pending/rejected template fails its run and
-- is reported, never sent as plain text.
CREATE TABLE IF NOT EXISTS public.recurring_broadcasts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  segment_id UUID REFERENCES public.broadcast_segments(id) ON DELETE SET NULL,
  audience_filter JSONB,
  template_name TEXT NOT NULL,
  template_language TEXT NOT NULL DEFAULT 'en_US',
  template_variables JSONB,
  weekday INTEGER NOT NULL CHECK (weekday >= 0 AND weekday <= 6),
  time_of_day TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Karachi',
  next_run_at TIMESTAMPTZ,
  last_run_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_recurring_broadcasts_account_id
  ON public.recurring_broadcasts(account_id);
CREATE INDEX IF NOT EXISTS idx_recurring_broadcasts_next_run
  ON public.recurring_broadcasts(next_run_at) WHERE is_active;

ALTER TABLE public.recurring_broadcasts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS recurring_broadcasts_select ON public.recurring_broadcasts;
CREATE POLICY recurring_broadcasts_select ON public.recurring_broadcasts
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS recurring_broadcasts_insert ON public.recurring_broadcasts;
CREATE POLICY recurring_broadcasts_insert ON public.recurring_broadcasts
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS recurring_broadcasts_update ON public.recurring_broadcasts;
CREATE POLICY recurring_broadcasts_update ON public.recurring_broadcasts
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS recurring_broadcasts_delete ON public.recurring_broadcasts;
CREATE POLICY recurring_broadcasts_delete ON public.recurring_broadcasts
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.recurring_broadcasts IS
  'Marketing & Broadcasts: recurring offers (weekday 0=Sunday..6=Saturday + time_of_day HH:MM in timezone). The run-due cron materialises due rows into broadcasts and advances next_run_at.';

-- --- channel_posts --------------------------------------------
-- WhatsApp Channel posts (https://whatsapp.com/channel/0029Vb5xoulHFxP1bXdZ1K3A).
-- HONEST LIMIT: Meta offers no Channel posting API, so wacrm
-- cannot auto-post. The UI gives a one-click copy + prefilled
-- composer text; the agent marks a post `posted` after putting it
-- on the Channel by hand. `status` is a manual record, never a
-- claim of an API send.
CREATE TABLE IF NOT EXISTS public.channel_posts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  title TEXT,
  body_text TEXT NOT NULL,
  link_url TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'copied', 'posted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  posted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_channel_posts_account_id
  ON public.channel_posts(account_id);

ALTER TABLE public.channel_posts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS channel_posts_select ON public.channel_posts;
CREATE POLICY channel_posts_select ON public.channel_posts
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS channel_posts_insert ON public.channel_posts;
CREATE POLICY channel_posts_insert ON public.channel_posts
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS channel_posts_update ON public.channel_posts;
CREATE POLICY channel_posts_update ON public.channel_posts
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS channel_posts_delete ON public.channel_posts;
CREATE POLICY channel_posts_delete ON public.channel_posts
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.channel_posts IS
  'Marketing & Broadcasts: WhatsApp Channel post drafts. No Channel posting API exists, so status is a manual record (draft -> copied -> posted by hand); never an API-send claim.';

-- --- competitors ------------------------------------------------
-- Competitor price watch: PUBLIC pages only, always with the
-- source URL. `current_price_rs` is the last observed price for
-- `service_name` on that competitor page; history lives in
-- competitor_price_history. Nothing is fetched behind a login.
CREATE TABLE IF NOT EXISTS public.competitors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  website_url TEXT NOT NULL,
  service_name TEXT NOT NULL,
  current_price_rs NUMERIC(12,2),
  last_checked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_competitors_account_id
  ON public.competitors(account_id);

ALTER TABLE public.competitors ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS competitors_select ON public.competitors;
CREATE POLICY competitors_select ON public.competitors
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS competitors_insert ON public.competitors;
CREATE POLICY competitors_insert ON public.competitors
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS competitors_update ON public.competitors;
CREATE POLICY competitors_update ON public.competitors
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS competitors_delete ON public.competitors;
CREATE POLICY competitors_delete ON public.competitors
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.competitors IS
  'Marketing & Broadcasts: competitor price watch (public pages only, source URL always stored). current_price_rs is the last observed price for service_name on website_url.';

-- --- competitor_price_history -----------------------------------
-- One row per price check, so the UI can show a trend and the
-- comparison against the user''s own store price is auditable.
CREATE TABLE IF NOT EXISTS public.competitor_price_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  competitor_id UUID NOT NULL REFERENCES public.competitors(id) ON DELETE CASCADE,
  price_rs NUMERIC(12,2) NOT NULL,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source_url TEXT
);

CREATE INDEX IF NOT EXISTS idx_competitor_price_history_competitor_id
  ON public.competitor_price_history(competitor_id);

ALTER TABLE public.competitor_price_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS competitor_price_history_select ON public.competitor_price_history;
CREATE POLICY competitor_price_history_select ON public.competitor_price_history
  FOR SELECT USING (EXISTS (
    SELECT 1 FROM public.competitors c
    WHERE c.id = competitor_price_history.competitor_id
      AND is_account_member(c.account_id)
  ));

DROP POLICY IF EXISTS competitor_price_history_insert ON public.competitor_price_history;
CREATE POLICY competitor_price_history_insert ON public.competitor_price_history
  FOR INSERT WITH CHECK (EXISTS (
    SELECT 1 FROM public.competitors c
    WHERE c.id = competitor_price_history.competitor_id
      AND is_account_member(c.account_id, 'agent')
  ));

DROP POLICY IF EXISTS competitor_price_history_update ON public.competitor_price_history;
CREATE POLICY competitor_price_history_update ON public.competitor_price_history
  FOR UPDATE USING (EXISTS (
    SELECT 1 FROM public.competitors c
    WHERE c.id = competitor_price_history.competitor_id
      AND is_account_member(c.account_id, 'agent')
  ));

DROP POLICY IF EXISTS competitor_price_history_delete ON public.competitor_price_history;
CREATE POLICY competitor_price_history_delete ON public.competitor_price_history
  FOR DELETE USING (EXISTS (
    SELECT 1 FROM public.competitors c
    WHERE c.id = competitor_price_history.competitor_id
      AND is_account_member(c.account_id, 'agent')
  ));

COMMENT ON TABLE public.competitor_price_history IS
  'Marketing & Broadcasts: one row per competitor price check (price + when + source URL), so trends and store-price comparisons stay auditable.';

-- --- conversations: ad attribution columns ---------------------
-- Click-to-WhatsApp ads carry a `referral` object on the inbound
-- webhook message (source_id / source_type / ctwa_clid). Storing
-- it here lets the attribution dashboard group customers and
-- orders by the ad that brought them. Full ROAS still needs the
-- Meta Marketing API + a connected ad account — these columns are
-- only the inbound half of that picture.
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS ad_source_id TEXT,
  ADD COLUMN IF NOT EXISTS ad_source_type TEXT,
  ADD COLUMN IF NOT EXISTS ad_ctwa_clid TEXT;

COMMENT ON COLUMN public.conversations.ad_source_id IS
  'Meta Ads tracking: referral.source_id from the inbound webhook message (the ad/page object that sent the customer), when the chat started from a click-to-WhatsApp ad. NULL otherwise.';
COMMENT ON COLUMN public.conversations.ad_source_type IS
  'Meta Ads tracking: referral.source_type (e.g. ''ad'') from the inbound webhook message.';
COMMENT ON COLUMN public.conversations.ad_ctwa_clid IS
  'Meta Ads tracking: referral.ctwa_clid click id from the inbound webhook message, when present.';

-- ============================================================
-- redeem_invitation guard: the new account-scoped tables hold
-- account data, so the guard must check them too — otherwise
-- redeeming an invitation would silently drop an account's
-- marketing data with the cascade delete.
--
-- The function is redefined in full (same body as migration 075
-- plus the UNION ALL lines for broadcast_segments,
-- recurring_broadcasts, channel_posts, competitors and
-- competitor_price_history — every earlier line is preserved);
-- nothing else about it changes. Idempotent — safe to re-run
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
