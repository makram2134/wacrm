-- ============================================================
-- 078_team_productivity.sql
--
-- Team & Agent Productivity (Phase 5, data layer): angry-customer
-- alerts, voice-note transcripts, agent shifts + round-robin
-- routing state, internal notes + @mentions, chat transfers,
-- shift handovers, quality audits, and approval requests.
--
-- No email is ever sent from these tables — @mentions and
-- assignments notify in-app only (there is no SMTP/Resend).
-- Prices are NEVER stored as the source of truth here — the
-- verified store price list (src/lib/store-prices.ts) is.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- ============================================================

-- ============================================================
-- Phase 5 fragment A — Inbox intelligence (Worker A)
--
-- angry_alerts: heuristic frustration alerts on customer chats.
-- A row is an ALERT / BADGE ONLY — it never auto-replies,
-- auto-blocks, or changes any AI state. Detection is heuristic
-- scoring (ALL CAPS, abusive words, frustration keywords,
-- punctuation bursts, message bursts); a high score means "this
-- thread looks frustrated", never "this customer is angry".
-- Payment-confirmation messages are never scored (see
-- src/lib/team/angry-alert.ts).
--
-- voice_transcripts: transcripts of customer voice notes, one row
-- per message. Nothing stored transcripts durably before this:
-- the webhook transcribes inline (voice-ordering hook + AI
-- auto-reply) and discards the transcript; the only stored
-- transcript was order_drafts.transcript, which is scoped to
-- order drafts, not inbox messages. The inbox reuses a stored
-- row and only calls Gemini when none exists.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- Assembled by the coordinator into migration 078; do NOT include
-- the redeem_invitation guard here (coordinator adds it once).
-- ============================================================

-- --- angry_alerts --------------------------------------------
CREATE TABLE IF NOT EXISTS public.angry_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
  score INTEGER NOT NULL DEFAULT 0 CHECK (score >= 0 AND score <= 100),
  level TEXT NOT NULL DEFAULT 'low'
    CHECK (level IN ('low', 'medium', 'high')),
  reasons TEXT[] NOT NULL DEFAULT '{}'::text[],
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'acknowledged')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  acknowledged_at TIMESTAMPTZ,
  acknowledged_by UUID
);

CREATE INDEX IF NOT EXISTS idx_angry_alerts_account_id
  ON public.angry_alerts(account_id);
CREATE INDEX IF NOT EXISTS idx_angry_alerts_open
  ON public.angry_alerts(conversation_id) WHERE status = 'open';

ALTER TABLE public.angry_alerts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS angry_alerts_select ON public.angry_alerts;
CREATE POLICY angry_alerts_select ON public.angry_alerts
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS angry_alerts_insert ON public.angry_alerts;
CREATE POLICY angry_alerts_insert ON public.angry_alerts
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS angry_alerts_update ON public.angry_alerts;
CREATE POLICY angry_alerts_update ON public.angry_alerts
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS angry_alerts_delete ON public.angry_alerts;
CREATE POLICY angry_alerts_delete ON public.angry_alerts
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.angry_alerts IS
  'Inbox intelligence: heuristic angry-customer alerts (badge only — never auto-replies, auto-blocks, or changes AI state). Payment-confirmation messages are never scored.';

-- --- voice_transcripts ---------------------------------------
CREATE TABLE IF NOT EXISTS public.voice_transcripts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  message_id UUID NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  transcript TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'gemini'
    CHECK (source IN ('gemini', 'manual')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT voice_transcripts_unique_message
    UNIQUE (message_id)
);

CREATE INDEX IF NOT EXISTS idx_voice_transcripts_account_id
  ON public.voice_transcripts(account_id);
CREATE INDEX IF NOT EXISTS idx_voice_transcripts_conversation_id
  ON public.voice_transcripts(conversation_id);

ALTER TABLE public.voice_transcripts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS voice_transcripts_select ON public.voice_transcripts;
CREATE POLICY voice_transcripts_select ON public.voice_transcripts
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS voice_transcripts_insert ON public.voice_transcripts;
CREATE POLICY voice_transcripts_insert ON public.voice_transcripts
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS voice_transcripts_update ON public.voice_transcripts;
CREATE POLICY voice_transcripts_update ON public.voice_transcripts
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS voice_transcripts_delete ON public.voice_transcripts;
CREATE POLICY voice_transcripts_delete ON public.voice_transcripts
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.voice_transcripts IS
  'Inbox intelligence: stored transcripts of customer voice notes (one row per message). Reused by the inbox; Gemini is only called when no row exists.';



-- ============================================================
-- Phase 5 fragment B (Worker B — Routing & performance)
--
-- Team & Agent Productivity (Phase 5, features 1–4):
-- round-robin assignment, shift status, workload balancing,
-- agent performance (computed, no table).
--
-- agent_shifts: one row per (account, member) holding the
-- member's shift status — available / busy / offline. No row
-- means available (code default), so routing keeps working for
-- accounts that never touched shifts. A member changes only
-- their own row in-app; admins may change anyone's (enforced
-- in the API route, not by RLS — RLS is member-scoped).
--
-- round_robin_state: one row per account holding the routing
-- toggle, the open-chat cap (default 10) and the rotation
-- pointer (last agent handed a chat). The cap is the workload
-- balancing setting; the pointer advances on every auto-assign.
--
-- Performance stats need no table: they are computed from
-- messages / orders / conversations at query time.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF
-- EXISTS). The coordinator assembles this fragment into the
-- Phase 5 migration with the other workers' fragments and adds
-- the redeem_invitation guard lines once.
-- ============================================================

-- --- agent_shifts ------------------------------------------------
CREATE TABLE IF NOT EXISTS public.agent_shifts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'available'
    CHECK (status IN ('available', 'busy', 'offline')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT agent_shifts_unique_member
    UNIQUE (account_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_agent_shifts_account_id
  ON public.agent_shifts(account_id);
CREATE INDEX IF NOT EXISTS idx_agent_shifts_user_id
  ON public.agent_shifts(user_id);

ALTER TABLE public.agent_shifts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS agent_shifts_select ON public.agent_shifts;
CREATE POLICY agent_shifts_select ON public.agent_shifts
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS agent_shifts_insert ON public.agent_shifts;
CREATE POLICY agent_shifts_insert ON public.agent_shifts
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS agent_shifts_update ON public.agent_shifts;
CREATE POLICY agent_shifts_update ON public.agent_shifts
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS agent_shifts_delete ON public.agent_shifts;
CREATE POLICY agent_shifts_delete ON public.agent_shifts
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.agent_shifts IS
  'Team & Agent Productivity: per-member shift status (available / busy / offline). No row means available. Round-robin routing only sends new chats to available agents.';

-- --- round_robin_state -------------------------------------------
CREATE TABLE IF NOT EXISTS public.round_robin_state (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT true,
  max_open_chats INTEGER NOT NULL DEFAULT 10 CHECK (max_open_chats >= 1),
  last_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.round_robin_state ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS round_robin_state_select ON public.round_robin_state;
CREATE POLICY round_robin_state_select ON public.round_robin_state
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS round_robin_state_insert ON public.round_robin_state;
CREATE POLICY round_robin_state_insert ON public.round_robin_state
  FOR INSERT WITH CHECK (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS round_robin_state_update ON public.round_robin_state;
CREATE POLICY round_robin_state_update ON public.round_robin_state
  FOR UPDATE USING (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS round_robin_state_delete ON public.round_robin_state;
CREATE POLICY round_robin_state_delete ON public.round_robin_state
  FOR DELETE USING (is_account_member(account_id, 'admin'));

COMMENT ON TABLE public.round_robin_state IS
  'Team & Agent Productivity: one row per account for round-robin routing — enabled toggle, open-chat cap (default 10, shared with workload balancing), and the rotation pointer (last agent handed a chat).';



-- ============================================================
-- Phase 5 fragment C (Worker C — Notes, transfer, handover, audit)
--
-- Team & Agent Productivity (Phase 5, features 1, 2, 3, 4):
-- internal notes with @mentions, chat transfers with an
-- AI-generated summary, shift handovers, and quality audits of
-- AI replies.
--
-- Privacy rules, all enforced by the shape of these tables:
--   - Notes are team-only. They are never sent to the customer and
--     never leave the app: @mentions notify IN-APP ONLY via
--     internal_note_mentions (unread badge). There is no email, no
--     SMTP and no Resend anywhere in this feature.
--   - A transfer writes only conversations.assigned_agent_id plus
--     one chat_transfers row. It never touches messages or AI state.
--   - A quality audit is read-only on messages: scores and notes
--     live only in quality_audits; a sent message is never edited.
--   - A handover is a record only: it never reassigns chats or
--     changes orders.
--
-- Prices are NEVER stored here — the verified store price list
-- (src/lib/store-prices.ts) is the only price source.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF
-- EXISTS). Assembled by the coordinator into the Phase 5
-- migration; do NOT include the redeem_invitation guard here
-- (coordinator adds it once).
-- ============================================================

-- --- internal_notes --------------------------------------------
-- Private notes on a chat, for the team only. One row per note;
-- the @mentioned teammates are rows in internal_note_mentions.
CREATE TABLE IF NOT EXISTS public.internal_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  author_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK (char_length(body) >= 1 AND char_length(body) <= 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_internal_notes_account_id
  ON public.internal_notes(account_id);
CREATE INDEX IF NOT EXISTS idx_internal_notes_conversation_id
  ON public.internal_notes(conversation_id, created_at);

ALTER TABLE public.internal_notes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS internal_notes_select ON public.internal_notes;
CREATE POLICY internal_notes_select ON public.internal_notes
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS internal_notes_insert ON public.internal_notes;
CREATE POLICY internal_notes_insert ON public.internal_notes
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS internal_notes_update ON public.internal_notes;
CREATE POLICY internal_notes_update ON public.internal_notes
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS internal_notes_delete ON public.internal_notes;
CREATE POLICY internal_notes_delete ON public.internal_notes
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.internal_notes IS
  'Team & Agent Productivity: private notes on a chat, visible only to the account team — never to the customer, never sent anywhere. @mentions are rows in internal_note_mentions.';

-- --- internal_note_mentions ------------------------------------
-- In-app-only @mention notifications: one row per (note, mentioned
-- teammate). Read = the teammate opened / marked it; read_at NULL
-- is the unread badge. No email is ever sent for a mention.
CREATE TABLE IF NOT EXISTS public.internal_note_mentions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  note_id UUID NOT NULL REFERENCES public.internal_notes(id) ON DELETE CASCADE,
  mentioned_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT internal_note_mentions_unique_note_user
    UNIQUE (note_id, mentioned_user_id)
);

CREATE INDEX IF NOT EXISTS idx_internal_note_mentions_account_id
  ON public.internal_note_mentions(account_id);
CREATE INDEX IF NOT EXISTS idx_internal_note_mentions_user_unread
  ON public.internal_note_mentions(mentioned_user_id, created_at DESC)
  WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_internal_note_mentions_note_id
  ON public.internal_note_mentions(note_id);

ALTER TABLE public.internal_note_mentions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS internal_note_mentions_select ON public.internal_note_mentions;
CREATE POLICY internal_note_mentions_select ON public.internal_note_mentions
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS internal_note_mentions_insert ON public.internal_note_mentions;
CREATE POLICY internal_note_mentions_insert ON public.internal_note_mentions
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS internal_note_mentions_update ON public.internal_note_mentions;
CREATE POLICY internal_note_mentions_update ON public.internal_note_mentions
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS internal_note_mentions_delete ON public.internal_note_mentions;
CREATE POLICY internal_note_mentions_delete ON public.internal_note_mentions
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.internal_note_mentions IS
  'Team & Agent Productivity: in-app-only @mention notifications for internal notes. read_at NULL = unread badge. No email/SMTP/Resend is involved — there is no mail provider.';

-- --- chat_transfers --------------------------------------------
-- Chat handed to another agent, with the handover summary
-- attached (hand-written, or the AI one-paragraph summary from
-- src/lib/ai/summary.ts). The summary is stored here, on the
-- transfer record, and shown to the receiving agent — never in
-- the chat, never to the customer.
CREATE TABLE IF NOT EXISTS public.chat_transfers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  from_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  to_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  summary TEXT CHECK (summary IS NULL OR char_length(summary) <= 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_transfers_account_id
  ON public.chat_transfers(account_id);
CREATE INDEX IF NOT EXISTS idx_chat_transfers_conversation_id
  ON public.chat_transfers(conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_transfers_to_user_id
  ON public.chat_transfers(to_user_id, created_at DESC);

ALTER TABLE public.chat_transfers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS chat_transfers_select ON public.chat_transfers;
CREATE POLICY chat_transfers_select ON public.chat_transfers
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS chat_transfers_insert ON public.chat_transfers;
CREATE POLICY chat_transfers_insert ON public.chat_transfers
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS chat_transfers_update ON public.chat_transfers;
CREATE POLICY chat_transfers_update ON public.chat_transfers
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS chat_transfers_delete ON public.chat_transfers;
CREATE POLICY chat_transfers_delete ON public.chat_transfers
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.chat_transfers IS
  'Team & Agent Productivity: chat transfer records (from agent, to agent, handover summary). The transfer itself writes only conversations.assigned_agent_id plus this row — messages and AI state are never touched.';

-- --- shift_handovers -------------------------------------------
-- End-of-shift note: the outgoing agent’s open chats, pending
-- orders and a free-text note, passed to the next agent.
-- to_user_id NULL = open handover, for whoever picks up the next
-- shift. acknowledged_at / acknowledged_by record the pickup.
-- A handover never reassigns chats or changes orders.
CREATE TABLE IF NOT EXISTS public.shift_handovers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  from_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  to_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  open_conversation_ids UUID[] NOT NULL DEFAULT '{}',
  pending_order_ids UUID[] NOT NULL DEFAULT '{}',
  note TEXT NOT NULL DEFAULT '' CHECK (char_length(note) <= 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  acknowledged_at TIMESTAMPTZ,
  acknowledged_by UUID REFERENCES auth.users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_shift_handovers_account_id
  ON public.shift_handovers(account_id);
CREATE INDEX IF NOT EXISTS idx_shift_handovers_to_user_id
  ON public.shift_handovers(to_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_shift_handovers_unacknowledged
  ON public.shift_handovers(account_id, created_at DESC)
  WHERE acknowledged_at IS NULL;

ALTER TABLE public.shift_handovers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS shift_handovers_select ON public.shift_handovers;
CREATE POLICY shift_handovers_select ON public.shift_handovers
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS shift_handovers_insert ON public.shift_handovers;
CREATE POLICY shift_handovers_insert ON public.shift_handovers
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS shift_handovers_update ON public.shift_handovers;
CREATE POLICY shift_handovers_update ON public.shift_handovers
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS shift_handovers_delete ON public.shift_handovers;
CREATE POLICY shift_handovers_delete ON public.shift_handovers
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.shift_handovers IS
  'Team & Agent Productivity: end-of-shift handovers (open chats, pending orders, free-text note) passed to the next agent. A record only — it never reassigns chats or changes orders.';

-- --- quality_audits --------------------------------------------
-- Reviewer scores (1–5) with notes for sampled AI replies. One
-- row per (message, reviewer): re-scoring revises the same row.
-- Sampling reads messages only (ai_generated = true); a sent
-- message is never edited by this feature.
CREATE TABLE IF NOT EXISTS public.quality_audits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  message_id UUID NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  reviewer_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  score SMALLINT NOT NULL CHECK (score >= 1 AND score <= 5),
  notes TEXT CHECK (notes IS NULL OR char_length(notes) <= 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT quality_audits_unique_message_reviewer
    UNIQUE (message_id, reviewer_user_id)
);

CREATE INDEX IF NOT EXISTS idx_quality_audits_account_id
  ON public.quality_audits(account_id);
CREATE INDEX IF NOT EXISTS idx_quality_audits_conversation_id
  ON public.quality_audits(conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_quality_audits_reviewer
  ON public.quality_audits(reviewer_user_id, created_at DESC);

ALTER TABLE public.quality_audits ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS quality_audits_select ON public.quality_audits;
CREATE POLICY quality_audits_select ON public.quality_audits
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS quality_audits_insert ON public.quality_audits;
CREATE POLICY quality_audits_insert ON public.quality_audits
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS quality_audits_update ON public.quality_audits;
CREATE POLICY quality_audits_update ON public.quality_audits
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS quality_audits_delete ON public.quality_audits;
CREATE POLICY quality_audits_delete ON public.quality_audits
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.quality_audits IS
  'Team & Agent Productivity: reviewer scores (1–5) with notes for sampled AI replies. Read-only sampling — scores live only here; sent messages are never edited.';



-- ============================================================
-- Phase 5 fragment D — Approval workflow (Worker D)
--
-- approval_requests: sensitive actions (refunds, discounts above
-- the negotiation floor) need an admin decision before they
-- apply. An agent files a request (kind + payload + status
-- pending); an admin approves or rejects it; the sensitive code
-- path consults checkApproval() in src/lib/team/approvals.ts.
--
-- FAIL-OPEN: until a call site opts in to enforcement, refunds
-- (src/lib/orders/refunds.ts) and discounts
-- (src/lib/sales/discounts.ts) behave exactly as today — this
-- fragment adds the table only; no existing behaviour changes.
-- A missing table reads as failOpen: true in checkApproval().
--
-- Auto-tagging needs NO new table: it reuses the existing `tags`
-- + `contact_tags` tables (migration 001, account-scoped by 017).
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- Assembled by the coordinator into migration 078; do NOT include
-- the redeem_invitation guard here (coordinator adds it once).
-- ============================================================

-- --- approval_requests ----------------------------------------
-- One row per approval request. payload is the action's inputs:
--   refund:   { order_id, amount_rs, reason? }
--   discount: { order_id?, discount_pct, reason? }
-- decided_by / decided_at are set by decideApprovalRequest(); a
-- request leaves `pending` exactly once (409 on a second decide).
CREATE TABLE IF NOT EXISTS public.approval_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('refund', 'discount')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  requested_by UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  decided_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_approval_requests_account_id
  ON public.approval_requests(account_id);
CREATE INDEX IF NOT EXISTS idx_approval_requests_status
  ON public.approval_requests(status);
CREATE INDEX IF NOT EXISTS idx_approval_requests_account_status
  ON public.approval_requests(account_id, status);

ALTER TABLE public.approval_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS approval_requests_select ON public.approval_requests;
CREATE POLICY approval_requests_select ON public.approval_requests
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS approval_requests_insert ON public.approval_requests;
CREATE POLICY approval_requests_insert ON public.approval_requests
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

-- Decides are admin-only at the API layer (requireRole('admin')
-- in PATCH /api/team/approvals); RLS update stays agent-level so
-- a future agent-side flow (e.g. withdrawing your own pending
-- request) is not locked out by policy.
DROP POLICY IF EXISTS approval_requests_update ON public.approval_requests;
CREATE POLICY approval_requests_update ON public.approval_requests
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS approval_requests_delete ON public.approval_requests;
CREATE POLICY approval_requests_delete ON public.approval_requests
  FOR DELETE USING (is_account_member(account_id, 'admin'));

COMMENT ON TABLE public.approval_requests IS
  'Team & Agent Productivity: approval workflow. Refunds and above-floor discounts need an admin decision (pending -> approved | rejected). Fail-open: without an approved request, call sites keep today''s behaviour until they opt in to enforcement.';



-- ============================================================
-- redeem_invitation guard: the new account-scoped tables hold
-- account data, so the guard must check them too — otherwise
-- redeeming an invitation would silently drop an account's
-- team-productivity data with the cascade delete.
--
-- The function is redefined in full (same body as migration 077
-- plus the UNION ALL lines for angry_alerts, voice_transcripts,
-- agent_shifts, round_robin_state, internal_notes,
-- internal_note_mentions, chat_transfers, shift_handovers,
-- quality_audits and approval_requests — every earlier line is
-- preserved); nothing else about it changes. Idempotent — safe
-- to re-run (CREATE OR REPLACE).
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
