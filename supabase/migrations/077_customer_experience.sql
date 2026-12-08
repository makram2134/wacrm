-- ============================================================
-- 077_customer_experience.sql
--
-- Customer Experience (Phase 4, data layer): lead scoring
-- support (custom fields + VIP flag), support tickets, order
-- feedback ratings, delivery proofs, experience settings,
-- voice settings + appointments + order drafts, customer
-- portal tokens, Urdu-script template drafts.
--
-- Prices are NEVER stored as the source of truth here — the
-- verified store price list (src/lib/store-prices.ts) is.
-- Feedback is a record only: no rating request is auto-sent.
-- Delivery proof is attached by hand; the URL is not verified.
-- No TTS provider is configured and no voice-clone sample
-- exists, so TTS answers 503 and the clone can never be ready
-- until the user sends a sample and a provider is wired in.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- ============================================================

-- ============================================================
-- Phase 4 fragment A — Contacts intelligence (Worker A)
--
-- contact_custom_field_values: free-form extra fields per contact
-- (e.g. city, preferred service), keyed by lowercase snake_case
-- field_key. This is separate from the definition-based
-- contact_custom_values table (tied to custom_fields rows): these
-- fields need no definition first — an agent types any key in the
-- contact panel and it is saved. One row per (account, contact,
-- key); the API upserts on that key.
--
-- contacts.is_vip: VIP flag for the priority VIP queue (feature 12).
-- Verified Buyer (feature 15) is computed from orders, not a column.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- Assembled by the coordinator into migration 077; do NOT include
-- the redeem_invitation guard here (coordinator adds it once).
-- ============================================================

-- --- contact_custom_field_values -------------------------------
CREATE TABLE IF NOT EXISTS public.contact_custom_field_values (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  field_key TEXT NOT NULL CHECK (field_key ~ '^[a-z][a-z0-9_]*$'),
  field_value TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT contact_custom_field_values_unique_key
    UNIQUE (account_id, contact_id, field_key)
);

CREATE INDEX IF NOT EXISTS idx_contact_custom_field_values_account_id
  ON public.contact_custom_field_values(account_id);
CREATE INDEX IF NOT EXISTS idx_contact_custom_field_values_contact_id
  ON public.contact_custom_field_values(contact_id);

ALTER TABLE public.contact_custom_field_values ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS contact_custom_field_values_select ON public.contact_custom_field_values;
CREATE POLICY contact_custom_field_values_select ON public.contact_custom_field_values
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS contact_custom_field_values_insert ON public.contact_custom_field_values;
CREATE POLICY contact_custom_field_values_insert ON public.contact_custom_field_values
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS contact_custom_field_values_update ON public.contact_custom_field_values;
CREATE POLICY contact_custom_field_values_update ON public.contact_custom_field_values
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS contact_custom_field_values_delete ON public.contact_custom_field_values;
CREATE POLICY contact_custom_field_values_delete ON public.contact_custom_field_values
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.contact_custom_field_values IS
  'Customer Experience: free-form extra fields per contact (city, preferred service, …). Keyed by lowercase snake_case field_key; one row per (account, contact, key). Separate from contact_custom_values, which is tied to owner-defined custom_fields rows.';

-- --- contacts.is_vip -------------------------------------------
-- VIP flag for the priority VIP queue: VIP customers’ chats sort
-- first in the inbox and carry a VIP badge.
ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS is_vip BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_contacts_is_vip
  ON public.contacts(account_id, is_vip) WHERE is_vip;

-- ============================================================
-- Phase 4 migration fragment B (Worker B — Tickets, feedback,
-- delay alerts, delivery proof)
--
-- Customer Experience (Phase 4, features 3, 4, 7, 11):
-- support tickets, post-delivery order feedback ratings,
-- delivery proofs, and the experience settings row that holds
-- the account's order_delay_hours threshold (default 48h).
--
-- Prices are NEVER stored as the source of truth here — the
-- verified store price list (src/lib/store-prices.ts) is.
-- Feedback is a record only: no rating request is auto-sent by
-- this feature; the agent asks through the existing
-- template/broadcast flow. Delivery proof is a record the agent
-- attaches by hand; nothing here verifies the screenshot URL.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF
-- EXISTS). The coordinator assembles this fragment into the
-- Phase 4 migration with the other workers' fragments and adds
-- the redeem_invitation guard lines once.
-- ============================================================

-- --- support_tickets ------------------------------------------
-- A complaint becomes a ticket: open -> in_progress -> resolved
-- (reopen returns it to open). Created from the Tickets page or
-- from a message via the inbox "Create ticket" action, which
-- passes contact_id / conversation_id through.
CREATE TABLE IF NOT EXISTS public.support_tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'in_progress', 'resolved')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_support_tickets_account_id
  ON public.support_tickets(account_id);
CREATE INDEX IF NOT EXISTS idx_support_tickets_contact_id
  ON public.support_tickets(contact_id);
CREATE INDEX IF NOT EXISTS idx_support_tickets_status
  ON public.support_tickets(status);

ALTER TABLE public.support_tickets ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS support_tickets_select ON public.support_tickets;
CREATE POLICY support_tickets_select ON public.support_tickets
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS support_tickets_insert ON public.support_tickets;
CREATE POLICY support_tickets_insert ON public.support_tickets
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS support_tickets_update ON public.support_tickets;
CREATE POLICY support_tickets_update ON public.support_tickets
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS support_tickets_delete ON public.support_tickets;
CREATE POLICY support_tickets_delete ON public.support_tickets
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.support_tickets IS
  'Customer Experience: support tickets (open -> in_progress -> resolved). A complaint becomes a ticket from the Tickets page or the inbox "Create ticket" action.';

-- --- order_feedback -------------------------------------------
-- One 1–5 star rating (+ optional comment) per delivered order.
-- Saving again updates the existing row (UNIQUE order_id).
-- Record + API + UI only: the rating request itself is sent by
-- the agent through the existing template/broadcast flow.
CREATE TABLE IF NOT EXISTS public.order_feedback (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
  comment TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (order_id)
);

CREATE INDEX IF NOT EXISTS idx_order_feedback_account_id
  ON public.order_feedback(account_id);
CREATE INDEX IF NOT EXISTS idx_order_feedback_order_id
  ON public.order_feedback(order_id);

ALTER TABLE public.order_feedback ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS order_feedback_select ON public.order_feedback;
CREATE POLICY order_feedback_select ON public.order_feedback
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS order_feedback_insert ON public.order_feedback;
CREATE POLICY order_feedback_insert ON public.order_feedback
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS order_feedback_update ON public.order_feedback;
CREATE POLICY order_feedback_update ON public.order_feedback
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS order_feedback_delete ON public.order_feedback;
CREATE POLICY order_feedback_delete ON public.order_feedback
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.order_feedback IS
  'Customer Experience: post-delivery 1–5 star rating (+ optional comment) per order, one row per order. Record only — no rating request is auto-sent.';

-- --- delivery_proofs ------------------------------------------
-- Proof attached to a delivered order: a screenshot URL or a
-- short note. Shown on the Orders page under the delivered
-- order. A record the agent attaches by hand; nothing here
-- verifies the URL points at a real delivery.
CREATE TABLE IF NOT EXISTS public.delivery_proofs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('screenshot', 'note')),
  media_url TEXT,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_delivery_proofs_account_id
  ON public.delivery_proofs(account_id);
CREATE INDEX IF NOT EXISTS idx_delivery_proofs_order_id
  ON public.delivery_proofs(order_id);

ALTER TABLE public.delivery_proofs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS delivery_proofs_select ON public.delivery_proofs;
CREATE POLICY delivery_proofs_select ON public.delivery_proofs
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS delivery_proofs_insert ON public.delivery_proofs;
CREATE POLICY delivery_proofs_insert ON public.delivery_proofs
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS delivery_proofs_update ON public.delivery_proofs;
CREATE POLICY delivery_proofs_update ON public.delivery_proofs
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS delivery_proofs_delete ON public.delivery_proofs;
CREATE POLICY delivery_proofs_delete ON public.delivery_proofs
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.delivery_proofs IS
  'Customer Experience: delivery proof attached to a delivered order (screenshot URL or note). Attached by hand by the agent; the URL is not verified.';

-- --- experience_settings --------------------------------------
-- Per-account Customer Experience settings. order_delay_hours
-- is the threshold for the delay alert: an open order is
-- overdue when created_at + order_delay_hours has passed
-- (default 48h). One row per account; absent row = defaults.
CREATE TABLE IF NOT EXISTS public.experience_settings (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  order_delay_hours INTEGER NOT NULL DEFAULT 48,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.experience_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS experience_settings_select ON public.experience_settings;
CREATE POLICY experience_settings_select ON public.experience_settings
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS experience_settings_insert ON public.experience_settings;
CREATE POLICY experience_settings_insert ON public.experience_settings
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS experience_settings_update ON public.experience_settings;
CREATE POLICY experience_settings_update ON public.experience_settings
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS experience_settings_delete ON public.experience_settings;
CREATE POLICY experience_settings_delete ON public.experience_settings
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.experience_settings IS
  'Customer Experience: per-account settings. order_delay_hours (default 48) is the overdue threshold for open orders.';

-- ============================================================
-- Phase 4 fragment C — Customer Experience: voice (Worker C)
--
-- voice_settings, appointments, order_drafts.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- RLS + policies follow the 076 pattern (is_account_member).
-- Does NOT include the redeem_invitation guard — the coordinator
-- assembles that once across all Phase 4 fragments.
--
-- HONEST LIMITS baked into the data model:
--   * voice_settings.tts_provider is a name only. No TTS
--     provider is configured, so TTS always answers
--     503 tts_not_configured until one is wired in — no fake
--     audio is ever stored or sent.
--   * voice_clone_status 'ready' is reachable only when a real
--     provider verifies the sample. A sample upload sets
--     'sample_uploaded', never 'ready', so the clone cannot speak
--     in the user's voice until he sends a 1–2 minute sample AND
--     a provider confirms it.
--   * order_drafts are DRAFTS only. A voice note never creates a
--     real order; only an explicit agent confirm does.
-- ============================================================

-- --- voice_settings -------------------------------------------
-- One row per account: TTS toggle + provider name, and the voice
-- clone's sample state. `tts_enabled` + `tts_provider` say what
-- the owner asked for; whether TTS actually works is decided by
-- src/lib/experience/tts.ts (no provider wired in today).
CREATE TABLE IF NOT EXISTS public.voice_settings (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  tts_enabled BOOLEAN NOT NULL DEFAULT false,
  tts_provider TEXT,
  voice_clone_status TEXT NOT NULL DEFAULT 'none'
    CHECK (voice_clone_status IN ('none', 'sample_needed', 'sample_uploaded', 'ready')),
  clone_sample_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.voice_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS voice_settings_select ON public.voice_settings;
CREATE POLICY voice_settings_select ON public.voice_settings
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS voice_settings_insert ON public.voice_settings;
CREATE POLICY voice_settings_insert ON public.voice_settings
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS voice_settings_update ON public.voice_settings;
CREATE POLICY voice_settings_update ON public.voice_settings
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS voice_settings_delete ON public.voice_settings;
CREATE POLICY voice_settings_delete ON public.voice_settings
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.voice_settings IS
  'Customer Experience: per-account voice settings — TTS toggle + provider name (no provider configured yet), and the voice-clone sample state (none / sample_needed / sample_uploaded / ready).';

-- --- appointments ---------------------------------------------
-- Booked call / appointment slots: when, with whom, why.
-- `status` is booked until the agent marks it completed or
-- cancelled; terminal states never reopen.
CREATE TABLE IF NOT EXISTS public.appointments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  scheduled_at TIMESTAMPTZ NOT NULL,
  purpose TEXT,
  status TEXT NOT NULL DEFAULT 'booked'
    CHECK (status IN ('booked', 'completed', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_appointments_account_id
  ON public.appointments(account_id);
CREATE INDEX IF NOT EXISTS idx_appointments_upcoming
  ON public.appointments(scheduled_at) WHERE status = 'booked';

ALTER TABLE public.appointments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS appointments_select ON public.appointments;
CREATE POLICY appointments_select ON public.appointments
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS appointments_insert ON public.appointments;
CREATE POLICY appointments_insert ON public.appointments
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS appointments_update ON public.appointments;
CREATE POLICY appointments_update ON public.appointments
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS appointments_delete ON public.appointments;
CREATE POLICY appointments_delete ON public.appointments
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.appointments IS
  'Customer Experience: booked call/appointment slots (contact + time + purpose). Upcoming reminders surface from the booked rows whose scheduled_at has not passed.';

-- --- order_drafts ---------------------------------------------
-- Order DRAFTS created from a customer's voice note (source
-- 'voice'): the transcribed order intent + the matched service
-- from the verified store price list. A draft is never a real
-- order — only an explicit agent confirm (which re-resolves
-- pricing from the store list) creates one. Payment
-- confirmations never reach this table: the voice-ordering hook
-- refuses them before a draft is written.
CREATE TABLE IF NOT EXISTS public.order_drafts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  source TEXT NOT NULL DEFAULT 'voice',
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'confirmed', 'cancelled')),
  transcript TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_order_drafts_account_id
  ON public.order_drafts(account_id);
CREATE INDEX IF NOT EXISTS idx_order_drafts_open
  ON public.order_drafts(contact_id) WHERE status = 'draft';

ALTER TABLE public.order_drafts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS order_drafts_select ON public.order_drafts;
CREATE POLICY order_drafts_select ON public.order_drafts
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS order_drafts_insert ON public.order_drafts;
CREATE POLICY order_drafts_insert ON public.order_drafts
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS order_drafts_update ON public.order_drafts;
CREATE POLICY order_drafts_update ON public.order_drafts
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS order_drafts_delete ON public.order_drafts;
CREATE POLICY order_drafts_delete ON public.order_drafts
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.order_drafts IS
  'Customer Experience: order drafts from voice notes (source voice). Drafts only — an agent confirm creates the real order; a voice note never does.';

-- ============================================================
-- D.sql — Phase 4 (Worker D): Customer portal + Urdu templates
--
-- Fragment of migration 077 (assembled by the coordinator).
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF
-- EXISTS). Do NOT include the redeem_invitation guard here —
-- the coordinator copies it once from 076 and adds UNION lines
-- for all new account-scoped tables.
--
-- portal_tokens: one row per minted customer-portal link. The
-- plaintext token is NEVER stored — only its SHA-256 hash
-- (token_hash). The public portal route looks the token up by
-- hash through the service role (no auth.uid() on a public
-- page); RLS below governs agent access only.
-- urdu_templates: Urdu-script WhatsApp template DRAFTS. Drafts
-- only — submission to Meta happens by hand outside the app,
-- and the existing ah_vision_followup_reminder template is
-- never stored here (the API rejects its name outright).
-- ============================================================

-- --- portal_tokens ------------------------------------------
-- Public customer-portal links. A token lives 30 days from
-- creation (expires_at); last_used_at is a best-effort usage
-- stamp written by the public route. Multiple live tokens per
-- contact are allowed — each mint creates a fresh row, because
-- only the hash is stored and an earlier link cannot be
-- re-derived.
CREATE TABLE IF NOT EXISTS public.portal_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_portal_tokens_account_id
  ON public.portal_tokens(account_id);
CREATE INDEX IF NOT EXISTS idx_portal_tokens_contact_id
  ON public.portal_tokens(contact_id);
CREATE INDEX IF NOT EXISTS idx_portal_tokens_expires_at
  ON public.portal_tokens(expires_at);

ALTER TABLE public.portal_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS portal_tokens_select ON public.portal_tokens;
CREATE POLICY portal_tokens_select ON public.portal_tokens
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS portal_tokens_insert ON public.portal_tokens;
CREATE POLICY portal_tokens_insert ON public.portal_tokens
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS portal_tokens_delete ON public.portal_tokens;
CREATE POLICY portal_tokens_delete ON public.portal_tokens
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.portal_tokens IS
  'Customer Experience: public portal links. token_hash is the SHA-256 of the plaintext token (never stored); the public route resolves it to one contact and returns only that contact''s orders. Tokens expire after 30 days.';

-- --- urdu_templates ------------------------------------------
-- Urdu-script WhatsApp template drafts. `status` tracks the
-- hand-submission lifecycle: draft (editable in-app) →
-- submitted (agent submitted it to Meta by hand) → approved /
-- rejected (Meta''s answer, recorded by the agent). Only drafts
-- may be edited or deleted.
CREATE TABLE IF NOT EXISTS public.urdu_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'utility',
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'submitted', 'approved', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_urdu_templates_account_id
  ON public.urdu_templates(account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_urdu_templates_account_name
  ON public.urdu_templates(account_id, name);

ALTER TABLE public.urdu_templates ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS urdu_templates_select ON public.urdu_templates;
CREATE POLICY urdu_templates_select ON public.urdu_templates
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS urdu_templates_insert ON public.urdu_templates;
CREATE POLICY urdu_templates_insert ON public.urdu_templates
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS urdu_templates_update ON public.urdu_templates;
CREATE POLICY urdu_templates_update ON public.urdu_templates
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS urdu_templates_delete ON public.urdu_templates;
CREATE POLICY urdu_templates_delete ON public.urdu_templates
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.urdu_templates IS
  'Customer Experience: Urdu-script WhatsApp template drafts. Drafts only — nothing here submits to Meta; the agent submits by hand and records the outcome in status. The ah_vision_followup_reminder template is never stored here.';


-- ============================================================
-- redeem_invitation guard: the new account-scoped tables hold
-- account data, so the guard must check them too — otherwise
-- redeeming an invitation would silently drop an account's
-- customer-experience data with the cascade delete.
--
-- The function is redefined in full (same body as migration 076
-- plus the UNION ALL lines for contact_custom_field_values,
-- support_tickets, order_feedback, delivery_proofs,
-- experience_settings, voice_settings, appointments,
-- order_drafts, portal_tokens and urdu_templates — every earlier
-- line is preserved); nothing else about it changes.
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
