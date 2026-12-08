-- ============================================================
-- 075_payments_orders.sql
--
-- Payments & Orders (Phase 2, data layer): payment-proof
-- analysis (vision + classifier + fraud alerts), refunds,
-- payment settings (JazzCash/Easypaisa details), customer
-- wallet + ledger, installments, subscriptions, group orders,
-- lucky draws and the waitlist, plus a wallet column on orders
-- and three new follow_ups kinds.
--
-- HONEST LIMITS (see src/lib/payments/*):
-- - "Fake screenshot check" is heuristics only (duplicate hash,
--   amount/number consistency against the order). True forensic
--   verification of a screenshot is NOT possible.
-- - "In-chat payment link" has no merchant API behind it — it
--   sends the admin-configured JazzCash/Easypaisa details as a
--   payment message; payment is confirmed only when proof
--   arrives and an agent confirms it.
-- - Refunds are record-keeping only — there is no payment rail
--   to auto-return money.
-- - A payment is NEVER auto-confirmed: vision/classifier output
--   only flags the order for the agent.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- ============================================================

-- --- payment_proofs ------------------------------------------
-- One analysis row per inbound image message: what the classifier
-- thought it was, what Gemini vision read off it (amount, sender
-- number), and whether it matched the open order. UNIQUE per
-- message — an image is analysed once.
CREATE TABLE IF NOT EXISTS public.payment_proofs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE CASCADE,
  classification TEXT NOT NULL DEFAULT 'unknown'
    CHECK (classification IN ('payment_proof', 'other', 'unknown')),
  amount_rs NUMERIC(12,2),
  sender_number TEXT,
  sender_name TEXT,
  image_sha256 TEXT,
  image_bytes BIGINT,
  vision_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (vision_status IN ('pending', 'done', 'unavailable', 'failed')),
  vision_error TEXT,
  matched BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (message_id)
);

CREATE INDEX IF NOT EXISTS idx_payment_proofs_account_id
  ON public.payment_proofs(account_id);
CREATE INDEX IF NOT EXISTS idx_payment_proofs_order_id
  ON public.payment_proofs(order_id);
CREATE INDEX IF NOT EXISTS idx_payment_proofs_image_sha256
  ON public.payment_proofs(image_sha256);

ALTER TABLE public.payment_proofs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS payment_proofs_select ON public.payment_proofs;
CREATE POLICY payment_proofs_select ON public.payment_proofs
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS payment_proofs_insert ON public.payment_proofs;
CREATE POLICY payment_proofs_insert ON public.payment_proofs
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS payment_proofs_update ON public.payment_proofs;
CREATE POLICY payment_proofs_update ON public.payment_proofs
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS payment_proofs_delete ON public.payment_proofs;
CREATE POLICY payment_proofs_delete ON public.payment_proofs
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.payment_proofs IS
  'Payments & Orders: one analysis row per inbound image — classifier verdict, Gemini vision extraction (amount, sender number) and whether it matched the open order. Vision output NEVER auto-confirms a payment; it only flags the order for the agent.';

-- --- payment_alerts ------------------------------------------
-- Agent-facing alerts raised by the payment checks: the same
-- screenshot reused across orders, amount/sender mismatches, or
-- a suspect screenshot. Hash matching only — an alert is a flag
-- for a human, never a verdict.
CREATE TABLE IF NOT EXISTS public.payment_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
  alert_type TEXT NOT NULL
    CHECK (alert_type IN ('duplicate_screenshot', 'amount_mismatch', 'sender_mismatch', 'fake_screenshot_suspect')),
  detail TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'resolved', 'dismissed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_alerts_account_id
  ON public.payment_alerts(account_id);
CREATE INDEX IF NOT EXISTS idx_payment_alerts_status
  ON public.payment_alerts(status);

ALTER TABLE public.payment_alerts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS payment_alerts_select ON public.payment_alerts;
CREATE POLICY payment_alerts_select ON public.payment_alerts
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS payment_alerts_insert ON public.payment_alerts;
CREATE POLICY payment_alerts_insert ON public.payment_alerts
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS payment_alerts_update ON public.payment_alerts;
CREATE POLICY payment_alerts_update ON public.payment_alerts
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS payment_alerts_delete ON public.payment_alerts;
CREATE POLICY payment_alerts_delete ON public.payment_alerts
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.payment_alerts IS
  'Payments & Orders: agent-facing payment flags (duplicate screenshot hash across orders, amount/sender mismatch, suspect screenshot). Hash matching only — a flag for a human, never a verdict.';

-- --- refunds ---------------------------------------------------
-- Refund requests: record-keeping only. There is no payment rail
-- to auto-return money; an approved refund means the agent will
-- send the money back manually and record it here.
CREATE TABLE IF NOT EXISTS public.refunds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  amount_rs NUMERIC(12,2) NOT NULL CHECK (amount_rs > 0),
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested', 'approved', 'rejected')),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ,
  decided_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_refunds_account_id
  ON public.refunds(account_id);
CREATE INDEX IF NOT EXISTS idx_refunds_order_id
  ON public.refunds(order_id);

ALTER TABLE public.refunds ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS refunds_select ON public.refunds;
CREATE POLICY refunds_select ON public.refunds
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS refunds_insert ON public.refunds;
CREATE POLICY refunds_insert ON public.refunds
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS refunds_update ON public.refunds;
CREATE POLICY refunds_update ON public.refunds
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS refunds_delete ON public.refunds;
CREATE POLICY refunds_delete ON public.refunds
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.refunds IS
  'Payments & Orders: refund requests (requested -> approved/rejected). Record-keeping only — no payment rail auto-returns money; an approved refund is sent manually by the agent.';

-- --- payment_settings ----------------------------------------
-- One row per account: the admin-configured JazzCash/Easypaisa
-- numbers/links sent to customers as the in-chat payment message.
-- No merchant API is connected; these are display details only.
CREATE TABLE IF NOT EXISTS public.payment_settings (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  jazzcash_number TEXT,
  easypaisa_number TEXT,
  jazzcash_link TEXT,
  easypaisa_link TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.payment_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS payment_settings_select ON public.payment_settings;
CREATE POLICY payment_settings_select ON public.payment_settings
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS payment_settings_insert ON public.payment_settings;
CREATE POLICY payment_settings_insert ON public.payment_settings
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS payment_settings_update ON public.payment_settings;
CREATE POLICY payment_settings_update ON public.payment_settings
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS payment_settings_delete ON public.payment_settings;
CREATE POLICY payment_settings_delete ON public.payment_settings
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.payment_settings IS
  'Payments & Orders: admin-configured JazzCash/Easypaisa numbers/links sent as the in-chat payment message. Display details only — no merchant API is connected, so payment is confirmed only when proof arrives and an agent confirms it.';

-- --- wallet_balances -----------------------------------------
-- Per-customer advance balance (store credit). One row per
-- (account, contact); balance is the sum of the ledger below.
CREATE TABLE IF NOT EXISTS public.wallet_balances (
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  balance_rs NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (balance_rs >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, contact_id)
);

CREATE INDEX IF NOT EXISTS idx_wallet_balances_account_id
  ON public.wallet_balances(account_id);

ALTER TABLE public.wallet_balances ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS wallet_balances_select ON public.wallet_balances;
CREATE POLICY wallet_balances_select ON public.wallet_balances
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS wallet_balances_insert ON public.wallet_balances;
CREATE POLICY wallet_balances_insert ON public.wallet_balances
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS wallet_balances_update ON public.wallet_balances;
CREATE POLICY wallet_balances_update ON public.wallet_balances
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS wallet_balances_delete ON public.wallet_balances;
CREATE POLICY wallet_balances_delete ON public.wallet_balances
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.wallet_balances IS
  'Payments & Orders: per-customer store-credit balance. The wallet_transactions ledger is the audit trail; this row is the current balance.';

-- --- wallet_transactions -------------------------------------
-- Append-only ledger of every wallet movement.
CREATE TABLE IF NOT EXISTS public.wallet_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('topup', 'deduction', 'adjustment')),
  amount_rs NUMERIC(12,2) NOT NULL CHECK (amount_rs > 0),
  order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wallet_transactions_account_id
  ON public.wallet_transactions(account_id);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_contact_id
  ON public.wallet_transactions(contact_id);

ALTER TABLE public.wallet_transactions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS wallet_transactions_select ON public.wallet_transactions;
CREATE POLICY wallet_transactions_select ON public.wallet_transactions
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS wallet_transactions_insert ON public.wallet_transactions;
CREATE POLICY wallet_transactions_insert ON public.wallet_transactions
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS wallet_transactions_update ON public.wallet_transactions;
CREATE POLICY wallet_transactions_update ON public.wallet_transactions
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS wallet_transactions_delete ON public.wallet_transactions;
CREATE POLICY wallet_transactions_delete ON public.wallet_transactions
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.wallet_transactions IS
  'Payments & Orders: append-only wallet ledger — every top-up, order deduction and manual adjustment, with the order it paid for when applicable.';

-- --- installments --------------------------------------------
-- Installment plans on large orders: each row is one payment.
CREATE TABLE IF NOT EXISTS public.installments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  installment_no INTEGER NOT NULL CHECK (installment_no > 0),
  amount_rs NUMERIC(12,2) NOT NULL CHECK (amount_rs > 0),
  due_date DATE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'paid')),
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (order_id, installment_no)
);

CREATE INDEX IF NOT EXISTS idx_installments_account_id
  ON public.installments(account_id);
CREATE INDEX IF NOT EXISTS idx_installments_order_id
  ON public.installments(order_id);

ALTER TABLE public.installments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS installments_select ON public.installments;
CREATE POLICY installments_select ON public.installments
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS installments_insert ON public.installments;
CREATE POLICY installments_insert ON public.installments
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS installments_update ON public.installments;
CREATE POLICY installments_update ON public.installments
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS installments_delete ON public.installments;
CREATE POLICY installments_delete ON public.installments
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.installments IS
  'Payments & Orders: installment plans on large orders — one row per payment (pending -> paid). The plan total equals the order amount due (total_rs - discount_rs - wallet_deducted_rs).';

-- --- subscriptions -------------------------------------------
-- Recurring services (e.g. CapCut monthly): the runner reminds
-- the customer and drafts the renewal order before next_renewal_at.
CREATE TABLE IF NOT EXISTS public.subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  service_name TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_price_rs NUMERIC(12,2) NOT NULL CHECK (unit_price_rs > 0),
  interval_days INTEGER NOT NULL DEFAULT 30 CHECK (interval_days > 0),
  next_renewal_at TIMESTAMPTZ NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  last_order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_account_id
  ON public.subscriptions(account_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_contact_id
  ON public.subscriptions(contact_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_next_renewal_at
  ON public.subscriptions(next_renewal_at);

ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS subscriptions_select ON public.subscriptions;
CREATE POLICY subscriptions_select ON public.subscriptions
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS subscriptions_insert ON public.subscriptions;
CREATE POLICY subscriptions_insert ON public.subscriptions
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS subscriptions_update ON public.subscriptions;
CREATE POLICY subscriptions_update ON public.subscriptions
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS subscriptions_delete ON public.subscriptions;
CREATE POLICY subscriptions_delete ON public.subscriptions
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.subscriptions IS
  'Payments & Orders: recurring services — the run-due runner creates a renewal follow-up before next_renewal_at. Prices are validated against the verified store list at subscription creation.';

-- --- group_orders --------------------------------------------
-- Group buying: N customers join one group order for a service;
-- when the threshold is reached every member gets the discount
-- (a group promo code is created and they are notified).
CREATE TABLE IF NOT EXISTS public.group_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  service_name TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_price_rs NUMERIC(12,2) NOT NULL CHECK (unit_price_rs > 0),
  threshold INTEGER NOT NULL CHECK (threshold > 1),
  discount_pct INTEGER NOT NULL DEFAULT 10
    CHECK (discount_pct >= 0 AND discount_pct <= 100),
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'completed', 'expired')),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_group_orders_account_id
  ON public.group_orders(account_id);

ALTER TABLE public.group_orders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS group_orders_select ON public.group_orders;
CREATE POLICY group_orders_select ON public.group_orders
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS group_orders_insert ON public.group_orders;
CREATE POLICY group_orders_insert ON public.group_orders
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS group_orders_update ON public.group_orders;
CREATE POLICY group_orders_update ON public.group_orders
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS group_orders_delete ON public.group_orders;
CREATE POLICY group_orders_delete ON public.group_orders
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.group_orders IS
  'Payments & Orders: group buying — when member count reaches threshold, the group completes: a group promo code is created and members are notified via follow-ups.';

-- --- group_order_members -------------------------------------
CREATE TABLE IF NOT EXISTS public.group_order_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_order_id UUID NOT NULL REFERENCES public.group_orders(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (group_order_id, contact_id)
);

CREATE INDEX IF NOT EXISTS idx_group_order_members_group_order_id
  ON public.group_order_members(group_order_id);

ALTER TABLE public.group_order_members ENABLE ROW LEVEL SECURITY;

-- Members have no account_id of their own — membership is checked
-- through the parent group order.
DROP POLICY IF EXISTS group_order_members_select ON public.group_order_members;
CREATE POLICY group_order_members_select ON public.group_order_members
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM public.group_orders g
      WHERE g.id = group_order_id AND is_account_member(g.account_id)
    )
  );

DROP POLICY IF EXISTS group_order_members_insert ON public.group_order_members;
CREATE POLICY group_order_members_insert ON public.group_order_members
  FOR INSERT WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.group_orders g
      WHERE g.id = group_order_id AND is_account_member(g.account_id, 'agent')
    )
  );

DROP POLICY IF EXISTS group_order_members_update ON public.group_order_members;
CREATE POLICY group_order_members_update ON public.group_order_members
  FOR UPDATE USING (
    EXISTS (
      SELECT 1 FROM public.group_orders g
      WHERE g.id = group_order_id AND is_account_member(g.account_id, 'agent')
    )
  );

DROP POLICY IF EXISTS group_order_members_delete ON public.group_order_members;
CREATE POLICY group_order_members_delete ON public.group_order_members
  FOR DELETE USING (
    EXISTS (
      SELECT 1 FROM public.group_orders g
      WHERE g.id = group_order_id AND is_account_member(g.account_id, 'agent')
    )
  );

COMMENT ON TABLE public.group_order_members IS
  'Payments & Orders: members of a group order — one row per (group, contact). order_id links the order the member placed for the group.';

-- --- lucky_draws ---------------------------------------------
-- Lucky draws attached to a broadcast: the winner is picked from
-- the broadcast responders and receives a promo code.
CREATE TABLE IF NOT EXISTS public.lucky_draws (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  broadcast_id UUID REFERENCES public.broadcasts(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'drawn', 'cancelled')),
  winner_contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  promo_code_id UUID REFERENCES public.promo_codes(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  drawn_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_lucky_draws_account_id
  ON public.lucky_draws(account_id);

ALTER TABLE public.lucky_draws ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS lucky_draws_select ON public.lucky_draws;
CREATE POLICY lucky_draws_select ON public.lucky_draws
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS lucky_draws_insert ON public.lucky_draws;
CREATE POLICY lucky_draws_insert ON public.lucky_draws
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS lucky_draws_update ON public.lucky_draws;
CREATE POLICY lucky_draws_update ON public.lucky_draws
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS lucky_draws_delete ON public.lucky_draws;
CREATE POLICY lucky_draws_delete ON public.lucky_draws
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.lucky_draws IS
  'Payments & Orders: lucky draws on a broadcast — the winner is picked from responders and receives a promo code (promo_codes row).';

-- --- waitlist --------------------------------------------------
-- Customers waiting for an unavailable service. One waiting row
-- per (account, service, contact) — enforced by a partial unique
-- index so a customer can re-join after being notified.
CREATE TABLE IF NOT EXISTS public.waitlist (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  service_name TEXT NOT NULL,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'waiting'
    CHECK (status IN ('waiting', 'notified', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  notified_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_waitlist_one_waiting
  ON public.waitlist(account_id, service_name, contact_id)
  WHERE status = 'waiting';

CREATE INDEX IF NOT EXISTS idx_waitlist_account_id
  ON public.waitlist(account_id);

ALTER TABLE public.waitlist ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS waitlist_select ON public.waitlist;
CREATE POLICY waitlist_select ON public.waitlist
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS waitlist_insert ON public.waitlist;
CREATE POLICY waitlist_insert ON public.waitlist
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS waitlist_update ON public.waitlist;
CREATE POLICY waitlist_update ON public.waitlist
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS waitlist_delete ON public.waitlist;
CREATE POLICY waitlist_delete ON public.waitlist
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.waitlist IS
  'Payments & Orders: waitlist for unavailable services — when the admin marks a service available, waiting customers are notified via follow-ups.';

-- --- orders: wallet column ------------------------------------
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS wallet_deducted_rs NUMERIC(12,2) NOT NULL DEFAULT 0;

COMMENT ON COLUMN public.orders.wallet_deducted_rs IS
  'Amount of this order paid from the customer wallet (store credit). Amount due = total_rs - discount_rs - wallet_deducted_rs.';

-- --- follow_ups: three new kinds ------------------------------
-- subscription_renewal (renewal reminder), waitlist_available
-- (service is back — you are on the waitlist), group_buy_ready
-- (threshold reached — your group discount is ready).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'follow_ups_kind_check'
  ) THEN
    ALTER TABLE public.follow_ups DROP CONSTRAINT follow_ups_kind_check;
  END IF;
END $$;

ALTER TABLE public.follow_ups
  ADD CONSTRAINT follow_ups_kind_check
  CHECK (kind IN (
    'price_question', 'abandoned_order', 'upsell_after_delivery',
    'subscription_renewal', 'waitlist_available', 'group_buy_ready'
  ));

COMMENT ON COLUMN public.follow_ups.kind IS
  'Follow-up kind: price_question (asked a price, went quiet), abandoned_order (order placed, payment never came), upsell_after_delivery (delivered — offer a related service), subscription_renewal (recurring service renews soon), waitlist_available (waitlisted service is back), group_buy_ready (group threshold reached).';

-- ============================================================
-- redeem_invitation guard: the new account-scoped tables hold
-- account data, so the guard must check them too — otherwise
-- redeeming an invitation would silently drop an account's
-- payments data with the cascade delete.
--
-- The function is redefined in full (same body as migration 074
-- plus the UNION ALL lines for payment_proofs, payment_alerts,
-- refunds, payment_settings, wallet_balances, wallet_transactions,
-- installments, subscriptions, group_orders, group_order_members,
-- lucky_draws and waitlist — every earlier line is preserved);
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
