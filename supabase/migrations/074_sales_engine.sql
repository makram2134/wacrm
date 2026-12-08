-- ============================================================
-- 074_sales_engine.sql
--
-- AI Sales Engine (Phase 1, data layer): sales settings,
-- bundles, promo codes, referrals, AI objection/FAQ entries and
-- price snapshots, plus discount columns on orders and follow-up
-- kind/message columns on follow_ups.
--
-- Prices are NEVER stored as the source of truth here — the
-- verified store price list (src/lib/store-prices.ts) is. Bundles
-- carry an admin-set bundle_price_rs; promo/loyalty/referral/
-- negotiated discounts are recorded on the order as discount_rs +
-- discount_reason and are always validated server-side
-- (src/lib/orders/pricing.ts, src/app/api/orders/route.ts).
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- ============================================================

-- --- sales_settings ------------------------------------------
-- One row per account: discount ceilings and loyalty/referral
-- percentages the AI and the orders API quote from. No row yet
-- means the defaults in src/lib/sales/settings.ts apply.
CREATE TABLE IF NOT EXISTS public.sales_settings (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  negotiation_max_discount_pct INTEGER NOT NULL DEFAULT 10
    CHECK (negotiation_max_discount_pct >= 0 AND negotiation_max_discount_pct <= 100),
  loyalty_discount_pct INTEGER NOT NULL DEFAULT 5
    CHECK (loyalty_discount_pct >= 0 AND loyalty_discount_pct <= 100),
  loyalty_min_delivered_orders INTEGER NOT NULL DEFAULT 2
    CHECK (loyalty_min_delivered_orders >= 0),
  referral_discount_pct INTEGER NOT NULL DEFAULT 5
    CHECK (referral_discount_pct >= 0 AND referral_discount_pct <= 100),
  referral_enabled BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.sales_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sales_settings_select ON public.sales_settings;
CREATE POLICY sales_settings_select ON public.sales_settings
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS sales_settings_insert ON public.sales_settings;
CREATE POLICY sales_settings_insert ON public.sales_settings
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS sales_settings_update ON public.sales_settings;
CREATE POLICY sales_settings_update ON public.sales_settings
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS sales_settings_delete ON public.sales_settings;
CREATE POLICY sales_settings_delete ON public.sales_settings
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.sales_settings IS
  'AI Sales Engine: per-account discount policy — negotiation ceiling, loyalty discount + minimum delivered orders, referral discount + on/off switch. No row means the defaults in src/lib/sales/settings.ts apply.';

-- --- bundles ---------------------------------------------------
-- Admin-built service bundles sold as one order line.
-- `items` is an array of {service_name, quantity, unit_price_rs};
-- every item must match a verified store-price entry at write time
-- (src/lib/sales/bundles.ts). `bundle_price_rs` is admin-set, never
-- computed from the items.
CREATE TABLE IF NOT EXISTS public.bundles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  items JSONB NOT NULL,
  bundle_price_rs NUMERIC(12,2) NOT NULL CHECK (bundle_price_rs > 0),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bundles_account_id
  ON public.bundles(account_id);

ALTER TABLE public.bundles ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS bundles_select ON public.bundles;
CREATE POLICY bundles_select ON public.bundles
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS bundles_insert ON public.bundles;
CREATE POLICY bundles_insert ON public.bundles
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS bundles_update ON public.bundles;
CREATE POLICY bundles_update ON public.bundles
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS bundles_delete ON public.bundles;
CREATE POLICY bundles_delete ON public.bundles
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.bundles IS
  'AI Sales Engine: admin-built service bundles sold as a single order line (service_name = ''Bundle: <name>''). bundle_price_rs is admin-set, never computed from items; items must match verified store prices at write time.';

-- --- promo_codes -----------------------------------------------
-- Discount codes the AI can offer and the orders API redeems.
-- `uses_count` increments once per successful discounted order.
CREATE TABLE IF NOT EXISTS public.promo_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  discount_type TEXT NOT NULL CHECK (discount_type IN ('percent', 'flat')),
  discount_value NUMERIC(12,2) NOT NULL CHECK (discount_value > 0),
  expires_at TIMESTAMPTZ,
  max_uses INTEGER,
  uses_count INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, code)
);

CREATE INDEX IF NOT EXISTS idx_promo_codes_account_id
  ON public.promo_codes(account_id);

ALTER TABLE public.promo_codes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS promo_codes_select ON public.promo_codes;
CREATE POLICY promo_codes_select ON public.promo_codes
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS promo_codes_insert ON public.promo_codes;
CREATE POLICY promo_codes_insert ON public.promo_codes
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS promo_codes_update ON public.promo_codes;
CREATE POLICY promo_codes_update ON public.promo_codes
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS promo_codes_delete ON public.promo_codes;
CREATE POLICY promo_codes_delete ON public.promo_codes
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.promo_codes IS
  'AI Sales Engine: discount codes (percent or flat Rs) redeemed server-side by POST /api/orders. Codes are stored uppercase; uses_count increments once per successful discounted order.';

-- --- referrals -------------------------------------------------
-- One row per referred customer: who referred them (by
-- deterministic code, src/lib/sales/referrals.ts) and whether the
-- reward has been given yet. `discount_rs` is the reward amount
-- granted when status flips to ''rewarded''.
CREATE TABLE IF NOT EXISTS public.referrals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  referrer_contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  referred_contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  referral_code TEXT NOT NULL,
  discount_rs NUMERIC(12,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'rewarded')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, referred_contact_id)
);

CREATE INDEX IF NOT EXISTS idx_referrals_account_id
  ON public.referrals(account_id);
CREATE INDEX IF NOT EXISTS idx_referrals_referrer_contact_id
  ON public.referrals(referrer_contact_id);

ALTER TABLE public.referrals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS referrals_select ON public.referrals;
CREATE POLICY referrals_select ON public.referrals
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS referrals_insert ON public.referrals;
CREATE POLICY referrals_insert ON public.referrals
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS referrals_update ON public.referrals;
CREATE POLICY referrals_update ON public.referrals
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS referrals_delete ON public.referrals;
CREATE POLICY referrals_delete ON public.referrals
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.referrals IS
  'AI Sales Engine: referral records — one per referred customer (UNIQUE per account + referred contact). status flips pending -> rewarded when the referrer''s reward is granted.';

-- --- ai_objections ---------------------------------------------
-- Canned AI replies for common customer objections
-- ("too expensive", "is it real followers?", ...). The AI layer
-- reads the active rows for the account; nothing here is sent
-- to a customer without the AI / agent path.
CREATE TABLE IF NOT EXISTS public.ai_objections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL,
  reply TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_objections_account_id
  ON public.ai_objections(account_id);

ALTER TABLE public.ai_objections ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_objections_select ON public.ai_objections;
CREATE POLICY ai_objections_select ON public.ai_objections
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS ai_objections_insert ON public.ai_objections;
CREATE POLICY ai_objections_insert ON public.ai_objections
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS ai_objections_update ON public.ai_objections;
CREATE POLICY ai_objections_update ON public.ai_objections
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS ai_objections_delete ON public.ai_objections;
CREATE POLICY ai_objections_delete ON public.ai_objections
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.ai_objections IS
  'AI Sales Engine: canned AI replies for common customer objections (e.g. price too high). Active rows are available to the AI reply path for the account.';

-- --- ai_faq_entries --------------------------------------------
-- Canned AI answers for frequently asked questions. Same
-- read path as ai_objections; managed from the sales API.
CREATE TABLE IF NOT EXISTS public.ai_faq_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_faq_entries_account_id
  ON public.ai_faq_entries(account_id);

ALTER TABLE public.ai_faq_entries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_faq_entries_select ON public.ai_faq_entries;
CREATE POLICY ai_faq_entries_select ON public.ai_faq_entries
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS ai_faq_entries_insert ON public.ai_faq_entries;
CREATE POLICY ai_faq_entries_insert ON public.ai_faq_entries
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS ai_faq_entries_update ON public.ai_faq_entries;
CREATE POLICY ai_faq_entries_update ON public.ai_faq_entries
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS ai_faq_entries_delete ON public.ai_faq_entries;
CREATE POLICY ai_faq_entries_delete ON public.ai_faq_entries
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.ai_faq_entries IS
  'AI Sales Engine: canned AI answers for frequently asked questions. Active rows are available to the AI reply path for the account.';

-- --- price_snapshots -------------------------------------------
-- Last-seen lowest price per service, per account — the baseline
-- the price-drop detector (src/lib/sales/price-drops.ts) compares
-- the live store list against. Upserted by the sales worker; one
-- row per (account, service).
CREATE TABLE IF NOT EXISTS public.price_snapshots (
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  service_name TEXT NOT NULL,
  price_rs NUMERIC(12,2) NOT NULL,
  seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, service_name)
);

CREATE INDEX IF NOT EXISTS idx_price_snapshots_account_id
  ON public.price_snapshots(account_id);

ALTER TABLE public.price_snapshots ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS price_snapshots_select ON public.price_snapshots;
CREATE POLICY price_snapshots_select ON public.price_snapshots
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS price_snapshots_insert ON public.price_snapshots;
CREATE POLICY price_snapshots_insert ON public.price_snapshots
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS price_snapshots_update ON public.price_snapshots;
CREATE POLICY price_snapshots_update ON public.price_snapshots
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS price_snapshots_delete ON public.price_snapshots;
CREATE POLICY price_snapshots_delete ON public.price_snapshots
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.price_snapshots IS
  'AI Sales Engine: last-seen lowest price per service per account. The price-drop detector compares the live store list against these rows; a live price below the snapshot is a price drop worth telling past askers about.';

-- --- orders: discount columns ----------------------------------
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS discount_rs NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS discount_reason TEXT,
  ADD COLUMN IF NOT EXISTS promo_code TEXT,
  ADD COLUMN IF NOT EXISTS bundle_id UUID REFERENCES public.bundles(id) ON DELETE SET NULL;

COMMENT ON COLUMN public.orders.discount_rs IS
  'Discount applied to this order in Rs (server-validated; see discount_reason). Amount due = total_rs - discount_rs. total_rs itself stays unit_price_rs * quantity.';
COMMENT ON COLUMN public.orders.discount_reason IS
  'Human-readable reasons for discount_rs, e.g. "Promo SAVE10: -Rs 150; Loyalty 5%: -Rs 75". NULL when no discount was applied.';
COMMENT ON COLUMN public.orders.promo_code IS
  'Promo code redeemed on this order (uppercase), if any.';
COMMENT ON COLUMN public.orders.bundle_id IS
  'Bundle sold on this order, if any (service_name = ''Bundle: <name>''). SET NULL if the bundle is deleted.';

-- --- follow_ups: kind + message columns -------------------------
ALTER TABLE public.follow_ups
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'price_question'
    CHECK (kind IN ('price_question', 'abandoned_order', 'upsell_after_delivery')),
  ADD COLUMN IF NOT EXISTS message_text TEXT;

COMMENT ON COLUMN public.follow_ups.kind IS
  'Follow-up kind (Phase 1 sales engine): price_question (asked a price, went quiet), abandoned_order (order placed, payment never came), upsell_after_delivery (delivered — offer a related service).';
COMMENT ON COLUMN public.follow_ups.message_text IS
  'Draft message text for this follow-up, when one was prepared. NULL when the runner only scheduled the reminder.';

-- ============================================================
-- redeem_invitation guard: the new account-scoped tables hold
-- account data, so the guard must check them too — otherwise
-- redeeming an invitation would silently drop an account's
-- sales data with the cascade delete.
--
-- The function is redefined in full (same body as migration 070
-- plus the UNION ALL lines for sales_settings, bundles,
-- promo_codes, referrals, ai_objections, ai_faq_entries and
-- price_snapshots — every earlier line is preserved); nothing
-- else about it changes. Idempotent — safe to re-run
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
