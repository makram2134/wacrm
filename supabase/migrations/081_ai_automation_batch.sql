-- ============================================================
-- 081_ai_automation_batch.sql
--
-- AI automation batch (8 features + SMM order workflow),
-- ordered 2026-12-08 ~23:19 PKT. Workers A–E, assembled by the
-- coordinator. 16 new account-scoped tables + follow_ups
-- sequence columns/kinds (Feature 5):
--   A: service_proofs, deal_descriptions
--   B: ai_api_keys, ai_head_instructions, ai_managers,
--      ai_agents, conversation_voice_settings
--   C: follow_ups.step + 2 new kinds (no new tables; labels
--      reuse tags/contact_tags)
--   D: bulk_campaigns, bulk_message_opt_outs, marketing_deals,
--      marketing_deal_distributions,
--      marketing_deal_distribution_recipients,
--      marketing_deal_settings
--   E: smm_settings, manual_orders, smm_status_checks
-- redeem_invitation guard redefined in full (080 baseline of
-- 78 tables + the 16 new tables = 94 tables; the recipients
-- table joins via its distribution, like group_order_members
-- in 080).
--
-- COORDINATOR FIX (merge-time): frag-c's kind CHECK omitted the
-- three 075 kinds (subscription_renewal, waitlist_available,
-- group_buy_ready) — restored here; dropping them would have
-- broken subscription/waitlist/group-buy follow-ups.
--
-- Prices are NEVER stored as the source of truth here — the
-- verified store price list (src/lib/store-prices.ts) is.
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- ============================================================

-- ============================================================
-- AI automation batch (Worker A) — Features 1 + 4
--
-- service_proofs: owner-registered proof media per service, for
--   automatic proof sending (Feature 4). The auto-reply reads this
--   table first; when a service has no row here it falls back to
--   the existing automations' media (send_media steps and service
--   poster header_image_urls). Rows are registered by the owner —
--   nothing here is ever invented by the AI.
-- deal_descriptions: history of AI-generated deal descriptions
--   (Feature 1) — one row per generation, so the agent can reuse
--   or audit a group post. Written best-effort from the API route;
--   a missing table means "not saved", never an error.
--
-- Prices are NEVER stored as the source of truth here — the
-- verified store price list (src/lib/store-prices.ts) is.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- Assembled by the coordinator into the batch migration; do NOT
-- include the redeem_invitation guard here (coordinator adds it once).
-- ============================================================

-- --- service_proofs ------------------------------------------
CREATE TABLE IF NOT EXISTS public.service_proofs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  -- Service name as in the verified store list
  -- (e.g. 'TikTok 1000 Likes'), or a category ('TikTok') for a
  -- poster that covers a whole service family.
  service_name TEXT NOT NULL,
  -- Public URL Meta fetches at send time (flow-media bucket URL).
  media_url TEXT NOT NULL,
  media_kind TEXT NOT NULL DEFAULT 'image' CHECK (media_kind IN ('image', 'video')),
  caption TEXT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, service_name)
);

ALTER TABLE public.service_proofs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS service_proofs_select ON public.service_proofs;
CREATE POLICY service_proofs_select ON public.service_proofs
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS service_proofs_insert ON public.service_proofs;
CREATE POLICY service_proofs_insert ON public.service_proofs
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS service_proofs_update ON public.service_proofs;
CREATE POLICY service_proofs_update ON public.service_proofs
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS service_proofs_delete ON public.service_proofs;
CREATE POLICY service_proofs_delete ON public.service_proofs
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.service_proofs IS
  'Owner-registered proof media per service for automatic proof sending (Feature 4). The AI sends only media from here or from existing automations — never an invented proof.';

-- --- deal_descriptions ---------------------------------------
CREATE TABLE IF NOT EXISTS public.deal_descriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  -- The payment-proof image message the description was generated for.
  message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
  description TEXT NOT NULL,
  -- Whether the generated text passed validateDealDescription
  -- (verified prices only, contact line present).
  valid BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.deal_descriptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS deal_descriptions_select ON public.deal_descriptions;
CREATE POLICY deal_descriptions_select ON public.deal_descriptions
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS deal_descriptions_insert ON public.deal_descriptions;
CREATE POLICY deal_descriptions_insert ON public.deal_descriptions
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS deal_descriptions_delete ON public.deal_descriptions;
CREATE POLICY deal_descriptions_delete ON public.deal_descriptions
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.deal_descriptions IS
  'History of AI-generated deal descriptions for group posts (Feature 1). Written best-effort by the deal-description route; nothing here is ever sent to a customer.';

-- ============================================================
-- Fragment B — Worker B (batch 8, Features 2 + 3)
--
-- Feature 2 — HEAD → MANAGER → AGENT hierarchy + key pool:
--   ai_api_keys: up to 6 extra AI keys per account (AES-256-GCM
--     encrypted with ENCRYPTION_KEY, same pattern as ai_configs).
--     Key VALUES are never returned to the client.
--   ai_head_instructions: one row per account — the HEAD's mind
--     (routing + oversight instructions, editable in Settings).
--   ai_managers: one manager per domain per account (sales,
--     support, follow_ups, orders, deals), each with its own
--     editable instructions (its mind).
--   ai_agents: single-purpose agents under a manager. Each agent
--     has exactly ONE instruction (its mind) plus hard boundaries,
--     and its OWN api key (ai_api_keys id, nullable — an agent
--     with no key runs on pool rotation / the primary key).
-- Feature 3 — per-chat AI voice reply mode:
--   conversation_voice_settings: one row per conversation —
--     male / female / random / text_only / voice_only / automatic
--     (default 'automatic': follow the customer's message type).
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF
-- EXISTS). Assembled by the coordinator into the batch migration;
-- do NOT include the redeem_invitation guard here (coordinator
-- adds it once).
-- ============================================================

-- --- ai_api_keys ---------------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic', 'openai_compatible')),
  model TEXT,
  base_url TEXT,
  api_key TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  last_used_at TIMESTAMPTZ,
  last_error TEXT,
  cooldown_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ai_api_keys_account_id_idx
  ON public.ai_api_keys (account_id);

ALTER TABLE public.ai_api_keys ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_api_keys_select ON public.ai_api_keys;
CREATE POLICY ai_api_keys_select ON public.ai_api_keys
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS ai_api_keys_insert ON public.ai_api_keys;
CREATE POLICY ai_api_keys_insert ON public.ai_api_keys
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS ai_api_keys_update ON public.ai_api_keys;
CREATE POLICY ai_api_keys_update ON public.ai_api_keys
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS ai_api_keys_delete ON public.ai_api_keys;
CREATE POLICY ai_api_keys_delete ON public.ai_api_keys
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.ai_api_keys IS
  'Extra AI API keys (max 6 per account, enforced in the API route) for the HEAD → MANAGER → AGENT hierarchy. api_key is AES-256-GCM encrypted with ENCRYPTION_KEY; never returned to clients. Multiple keys distribute usage across keys — they do NOT make token limits unlimited.';

-- --- ai_head_instructions ------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_head_instructions (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  instructions TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.ai_head_instructions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_head_instructions_select ON public.ai_head_instructions;
CREATE POLICY ai_head_instructions_select ON public.ai_head_instructions
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS ai_head_instructions_insert ON public.ai_head_instructions;
CREATE POLICY ai_head_instructions_insert ON public.ai_head_instructions
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS ai_head_instructions_update ON public.ai_head_instructions;
CREATE POLICY ai_head_instructions_update ON public.ai_head_instructions
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS ai_head_instructions_delete ON public.ai_head_instructions;
CREATE POLICY ai_head_instructions_delete ON public.ai_head_instructions
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.ai_head_instructions IS
  'The HEAD AI''s mind: routing + oversight instructions for the account (editable in Settings). When no row exists the code default applies.';

-- --- ai_managers ---------------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_managers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  domain TEXT NOT NULL CHECK (domain IN ('sales', 'support', 'follow_ups', 'orders', 'deals')),
  name TEXT NOT NULL,
  instructions TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, domain)
);

CREATE INDEX IF NOT EXISTS ai_managers_account_id_idx
  ON public.ai_managers (account_id);

ALTER TABLE public.ai_managers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_managers_select ON public.ai_managers;
CREATE POLICY ai_managers_select ON public.ai_managers
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS ai_managers_insert ON public.ai_managers;
CREATE POLICY ai_managers_insert ON public.ai_managers
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS ai_managers_update ON public.ai_managers;
CREATE POLICY ai_managers_update ON public.ai_managers
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS ai_managers_delete ON public.ai_managers;
CREATE POLICY ai_managers_delete ON public.ai_managers
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.ai_managers IS
  'One manager per domain per account. instructions is the manager''s mind (domain, how to distribute tasks to its agents, how to check their work, what to escalate to the head).';

-- --- ai_agents -----------------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_agents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  manager_id UUID NOT NULL REFERENCES public.ai_managers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  instruction TEXT NOT NULL,
  api_key_id UUID REFERENCES public.ai_api_keys(id) ON DELETE SET NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  last_used_at TIMESTAMPTZ,
  last_error TEXT,
  cooldown_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ai_agents_account_id_idx
  ON public.ai_agents (account_id);

CREATE INDEX IF NOT EXISTS ai_agents_manager_id_idx
  ON public.ai_agents (manager_id);

ALTER TABLE public.ai_agents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_agents_select ON public.ai_agents;
CREATE POLICY ai_agents_select ON public.ai_agents
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS ai_agents_insert ON public.ai_agents;
CREATE POLICY ai_agents_insert ON public.ai_agents
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS ai_agents_update ON public.ai_agents;
CREATE POLICY ai_agents_update ON public.ai_agents
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS ai_agents_delete ON public.ai_agents;
CREATE POLICY ai_agents_delete ON public.ai_agents
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.ai_agents IS
  'Single-purpose agents under a manager. instruction is the agent''s mind: exactly ONE job plus hard boundaries (what it must NEVER do, when to hand back to its manager). api_key_id is the agent''s OWN key; NULL means pool rotation / primary key.';

-- --- conversation_voice_settings ------------------------------
CREATE TABLE IF NOT EXISTS public.conversation_voice_settings (
  conversation_id UUID PRIMARY KEY REFERENCES public.conversations(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  voice_mode TEXT NOT NULL DEFAULT 'automatic'
    CHECK (voice_mode IN ('male', 'female', 'random', 'text_only', 'voice_only', 'automatic')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS conversation_voice_settings_account_id_idx
  ON public.conversation_voice_settings (account_id);

ALTER TABLE public.conversation_voice_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS conversation_voice_settings_select ON public.conversation_voice_settings;
CREATE POLICY conversation_voice_settings_select ON public.conversation_voice_settings
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS conversation_voice_settings_insert ON public.conversation_voice_settings;
CREATE POLICY conversation_voice_settings_insert ON public.conversation_voice_settings
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS conversation_voice_settings_update ON public.conversation_voice_settings;
CREATE POLICY conversation_voice_settings_update ON public.conversation_voice_settings
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS conversation_voice_settings_delete ON public.conversation_voice_settings;
CREATE POLICY conversation_voice_settings_delete ON public.conversation_voice_settings
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.conversation_voice_settings IS
  'Per-chat AI voice reply mode. automatic (default): voice note in → voice note out, text in → text out. male/female/random/voice_only always reply in voice; text_only never does.';

-- ============================================================
-- frag-c.sql — Worker C (Features 5 + 6), wacrm AI-automation batch
--
-- Feature 5 (smart follow-up sequences) needs TWO changes to the
-- existing `follow_ups` table — nothing else:
--   1. `step` — the 1-based step number inside a sequence, so the
--      runner can chain step N+1 after step N is sent.
--   2. `kind` — two new values, `silent_after_details` and
--      `busy_payment_pending`, alongside the migration-074 values.
--      The 074 inline CHECK is named `follow_ups_kind_check` by
--      Postgres convention; it is dropped and re-added with the
--      wider list. (If 074 was never applied there is no kind
--      column and the DO block below skips the constraint change;
--      the adapter's legacy-column fallback keeps the old flow
--      working until then.)
--
-- Feature 6 (customer labels) needs NO new table: labels reuse the
-- existing `tags` (one row per account, name = label key) +
-- `contact_tags` tables, whose RLS already scopes them per
-- account. No new policies are needed for either feature, and the
-- existing follow_ups policies already cover the altered table.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP IF EXISTS).
-- The redeem_invitation guard is NOT included here; the
-- coordinator assembles it once for the whole batch.
-- ============================================================

-- --- follow_ups.step (Feature 5) -------------------------------
ALTER TABLE public.follow_ups
  ADD COLUMN IF NOT EXISTS step INTEGER NOT NULL DEFAULT 1
    CHECK (step >= 1);

COMMENT ON COLUMN public.follow_ups.step IS
  'Smart follow-up sequence step (Feature 5, 1-based). One-shot reminders (price_question, abandoned_order, upsell_after_delivery) are always step 1; sequence rows chain step N+1 after step N is sent.';

-- --- follow_ups.kind: two new sequence kinds (Feature 5) --------
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'follow_ups'
      AND column_name = 'kind'
  ) THEN
    ALTER TABLE public.follow_ups
      DROP CONSTRAINT IF EXISTS follow_ups_kind_check;
    ALTER TABLE public.follow_ups
      ADD CONSTRAINT follow_ups_kind_check CHECK (kind IN (
        'price_question',
        'abandoned_order',
        'upsell_after_delivery',
        'subscription_renewal',
        'waitlist_available',
        'group_buy_ready',
        'silent_after_details',
        'busy_payment_pending'
      ));
  END IF;
END $$;

COMMENT ON COLUMN public.follow_ups.kind IS
  'Follow-up kind: price_question (asked a price, went quiet), abandoned_order (order placed, payment never came), upsell_after_delivery (delivered — offer a related service), subscription_renewal (recurring service renews soon), waitlist_available (waitlisted service is back), group_buy_ready (group threshold reached), silent_after_details (Feature 5: details + pricing sent, customer silent — 10m/5m/30m cadence), busy_payment_pending (Feature 5: customer promised to come back / pay / confirm — 6h/24h cadence).';

-- ============================================================
-- Worker D fragment — Bulk Messaging (Feature 7) + Smart Deal
-- Distribution (Feature 8).
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF
-- EXISTS). RLS policies follow migrations 074–080
-- (is_account_member). Do NOT include the redeem_invitation
-- guard here — the coordinator assembles it once.
--
-- NOTE: the name `deals` is already taken by the sales-pipeline
-- deals table (migration 001), so the marketing tables are
-- prefixed `marketing_deal_*`.
--
-- Tables:
--   bulk_campaigns                     — Feature 7 offer record,
--     linked to the broadcasts row that actually sends it
--     (delivery lives in broadcast_recipients; see
--     src/lib/bulk-messaging/campaign.ts).
--   bulk_message_opt_outs              — contacts that opted out
--     of bulk messages; skipped by every bulk campaign + deal.
--   marketing_deals                    — Feature 8 deal (offer +
--     verified store service/price + media + template).
--   marketing_deal_distributions       — one AI analysis run per
--     deal (pending_review → sending → sent).
--   marketing_deal_distribution_recipients — per-customer
--     relevance row (score, reasons, status, exclusion reason).
--   marketing_deal_settings            — account auto-send toggle
--     (default false = review required).
-- ============================================================

-- --- bulk_campaigns -------------------------------------------
CREATE TABLE IF NOT EXISTS public.bulk_campaigns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  broadcast_id UUID REFERENCES public.broadcasts(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  template_name TEXT NOT NULL,
  template_language TEXT NOT NULL DEFAULT 'en_US',
  image_urls TEXT[] NOT NULL DEFAULT '{}',
  voice_url TEXT,
  buttons JSONB NOT NULL DEFAULT '[]'::jsonb,
  total_selected INTEGER NOT NULL DEFAULT 0,
  skipped_blocked INTEGER NOT NULL DEFAULT 0,
  skipped_opted_out INTEGER NOT NULL DEFAULT 0,
  skipped_invalid_phone INTEGER NOT NULL DEFAULT 0,
  skipped_duplicates INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'sending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bulk_campaigns_account_id
  ON public.bulk_campaigns(account_id);

ALTER TABLE public.bulk_campaigns ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS bulk_campaigns_select ON public.bulk_campaigns;
CREATE POLICY bulk_campaigns_select ON public.bulk_campaigns
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS bulk_campaigns_insert ON public.bulk_campaigns;
CREATE POLICY bulk_campaigns_insert ON public.bulk_campaigns
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS bulk_campaigns_update ON public.bulk_campaigns;
CREATE POLICY bulk_campaigns_update ON public.bulk_campaigns
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS bulk_campaigns_delete ON public.bulk_campaigns;
CREATE POLICY bulk_campaigns_delete ON public.bulk_campaigns
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.bulk_campaigns IS
  'Feature 7: bulk message campaign (offer + guard outcome). The send itself is a broadcasts row (broadcast_id); per-recipient delivery is read from broadcast_recipients. Voice notes are stored here, never sent as business-initiated messages.';

-- --- bulk_message_opt_outs ------------------------------------
CREATE TABLE IF NOT EXISTS public.bulk_message_opt_outs (
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, contact_id)
);

CREATE INDEX IF NOT EXISTS idx_bulk_message_opt_outs_contact_id
  ON public.bulk_message_opt_outs(contact_id);

ALTER TABLE public.bulk_message_opt_outs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS bulk_message_opt_outs_select ON public.bulk_message_opt_outs;
CREATE POLICY bulk_message_opt_outs_select ON public.bulk_message_opt_outs
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS bulk_message_opt_outs_insert ON public.bulk_message_opt_outs;
CREATE POLICY bulk_message_opt_outs_insert ON public.bulk_message_opt_outs
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS bulk_message_opt_outs_delete ON public.bulk_message_opt_outs;
CREATE POLICY bulk_message_opt_outs_delete ON public.bulk_message_opt_outs
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.bulk_message_opt_outs IS
  'Feature 7/8 policy guard: contacts that opted out of bulk messages. Skipped by every bulk campaign and deal distribution.';

-- --- marketing_deals ------------------------------------------
CREATE TABLE IF NOT EXISTS public.marketing_deals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  service_name TEXT NOT NULL,
  service_category TEXT NOT NULL DEFAULT '',
  price_rs INTEGER,
  template_name TEXT NOT NULL,
  template_language TEXT NOT NULL DEFAULT 'en_US',
  image_urls TEXT[] NOT NULL DEFAULT '{}',
  video_urls TEXT[] NOT NULL DEFAULT '{}',
  voice_url TEXT,
  buttons JSONB NOT NULL DEFAULT '[]'::jsonb,
  auto_send BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_marketing_deals_account_id
  ON public.marketing_deals(account_id);

ALTER TABLE public.marketing_deals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS marketing_deals_select ON public.marketing_deals;
CREATE POLICY marketing_deals_select ON public.marketing_deals
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS marketing_deals_insert ON public.marketing_deals;
CREATE POLICY marketing_deals_insert ON public.marketing_deals
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS marketing_deals_update ON public.marketing_deals;
CREATE POLICY marketing_deals_update ON public.marketing_deals
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS marketing_deals_delete ON public.marketing_deals;
CREATE POLICY marketing_deals_delete ON public.marketing_deals
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.marketing_deals IS
  'Feature 8: smart deal (offer + verified store service/price from src/lib/store-prices.ts + media + approved template). price_rs is validated server-side against the store list; it is never invented.';

-- --- marketing_deal_distributions ------------------------------
CREATE TABLE IF NOT EXISTS public.marketing_deal_distributions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  deal_id UUID NOT NULL REFERENCES public.marketing_deals(id) ON DELETE CASCADE,
  broadcast_id UUID REFERENCES public.broadcasts(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending_review',
  ai_applied BOOLEAN NOT NULL DEFAULT false,
  ai_error TEXT,
  included_count INTEGER NOT NULL DEFAULT 0,
  excluded_count INTEGER NOT NULL DEFAULT 0,
  sent_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_marketing_deal_distributions_account_id
  ON public.marketing_deal_distributions(account_id);
CREATE INDEX IF NOT EXISTS idx_marketing_deal_distributions_deal_id
  ON public.marketing_deal_distributions(deal_id);

ALTER TABLE public.marketing_deal_distributions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS marketing_deal_distributions_select ON public.marketing_deal_distributions;
CREATE POLICY marketing_deal_distributions_select ON public.marketing_deal_distributions
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS marketing_deal_distributions_insert ON public.marketing_deal_distributions;
CREATE POLICY marketing_deal_distributions_insert ON public.marketing_deal_distributions
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS marketing_deal_distributions_update ON public.marketing_deal_distributions;
CREATE POLICY marketing_deal_distributions_update ON public.marketing_deal_distributions
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS marketing_deal_distributions_delete ON public.marketing_deal_distributions;
CREATE POLICY marketing_deal_distributions_delete ON public.marketing_deal_distributions
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.marketing_deal_distributions IS
  'Feature 8: one AI analysis run per deal. pending_review until the user approves (or auto-send fires when both toggles are on).';

-- --- marketing_deal_distribution_recipients --------------------
CREATE TABLE IF NOT EXISTS public.marketing_deal_distribution_recipients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  distribution_id UUID NOT NULL REFERENCES public.marketing_deal_distributions(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  broadcast_id UUID REFERENCES public.broadcasts(id) ON DELETE SET NULL,
  relevance_score INTEGER NOT NULL DEFAULT 0,
  reasons TEXT[] NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'excluded',
  exclusion_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_marketing_deal_dist_recipients_distribution_id
  ON public.marketing_deal_distribution_recipients(distribution_id);
CREATE INDEX IF NOT EXISTS idx_marketing_deal_dist_recipients_contact_id
  ON public.marketing_deal_distribution_recipients(contact_id);

ALTER TABLE public.marketing_deal_distribution_recipients ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS marketing_deal_dist_recipients_select ON public.marketing_deal_distribution_recipients;
CREATE POLICY marketing_deal_dist_recipients_select ON public.marketing_deal_distribution_recipients
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM public.marketing_deal_distributions d
      WHERE d.id = distribution_id AND is_account_member(d.account_id)
    )
  );

DROP POLICY IF EXISTS marketing_deal_dist_recipients_insert ON public.marketing_deal_distribution_recipients;
CREATE POLICY marketing_deal_dist_recipients_insert ON public.marketing_deal_distribution_recipients
  FOR INSERT WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.marketing_deal_distributions d
      WHERE d.id = distribution_id AND is_account_member(d.account_id, 'agent')
    )
  );

DROP POLICY IF EXISTS marketing_deal_dist_recipients_update ON public.marketing_deal_distribution_recipients;
CREATE POLICY marketing_deal_dist_recipients_update ON public.marketing_deal_distribution_recipients
  FOR UPDATE USING (
    EXISTS (
      SELECT 1 FROM public.marketing_deal_distributions d
      WHERE d.id = distribution_id AND is_account_member(d.account_id, 'agent')
    )
  );

DROP POLICY IF EXISTS marketing_deal_dist_recipients_delete ON public.marketing_deal_distribution_recipients;
CREATE POLICY marketing_deal_dist_recipients_delete ON public.marketing_deal_distribution_recipients
  FOR DELETE USING (
    EXISTS (
      SELECT 1 FROM public.marketing_deal_distributions d
      WHERE d.id = distribution_id AND is_account_member(d.account_id, 'agent')
    )
  );

COMMENT ON TABLE public.marketing_deal_distribution_recipients IS
  'Feature 8: per-customer relevance row for a distribution. status: approved_pending (AI included, awaiting review) / excluded / sent. exclusion_reason records exactly why an irrelevant customer was left out.';

-- --- marketing_deal_settings -----------------------------------
CREATE TABLE IF NOT EXISTS public.marketing_deal_settings (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  auto_send_enabled BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.marketing_deal_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS marketing_deal_settings_select ON public.marketing_deal_settings;
CREATE POLICY marketing_deal_settings_select ON public.marketing_deal_settings
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS marketing_deal_settings_insert ON public.marketing_deal_settings;
CREATE POLICY marketing_deal_settings_insert ON public.marketing_deal_settings
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS marketing_deal_settings_update ON public.marketing_deal_settings;
CREATE POLICY marketing_deal_settings_update ON public.marketing_deal_settings
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.marketing_deal_settings IS
  'Feature 8: account auto-send toggle. Default false = every deal needs review + approval. Auto-send only fires when this AND the deal auto_send are both on.';

-- ============================================================
-- Feature 9 fragment — SMM Panel Manual-Order Workflow
-- (Worker E)
--
-- smm_settings: per-account SMM panel API config — base URL,
-- AES-256-GCM-encrypted API key (same pattern as the WhatsApp /
-- AI keys), optional panel type label. The key is NEVER returned
-- by any read path (GET /api/smm/settings reports has_api_key
-- only).
--
-- manual_orders: the "Manual – Confirmed Payment but Not Ordered"
-- queue. One entry per wacrm order (UNIQUE order_id): created by
-- the webhook when a payment-confirmed customer sends a service
-- link, updated with the panel Order ID by the owner. Statuses:
--   awaiting_order_id -> placed (Order ID saved, awaiting first
--   panel check) -> pending / in_progress / processing /
--   completed / partial / canceled (panel-reported).
-- completed / partial / canceled are terminal: notifications stop.
--
-- smm_status_checks: append-only log of panel status checks
-- (raw + mapped status, whether a customer notification went
-- out on that check).
--
-- Panel confirmed 2026-12-08 from the panel's own API docs
-- (pakistanpanels.org/api/v2, standard SMM-panel format:
-- key + action, balance/status/add/services/refill/cancel).
-- Status checking stays "not configured" until a VALID API key is
-- saved in settings: the key first provided was rejected by the
-- panel as invalid, so the owner must re-copy it from the panel's
-- Account page. The manual section + Add Order ID work fully on
-- their own regardless.
--
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- Assembled by the coordinator into the batch migration; do NOT
-- include the redeem_invitation guard here (coordinator adds it once).
-- ============================================================

-- --- smm_settings --------------------------------------------
CREATE TABLE IF NOT EXISTS public.smm_settings (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  api_base_url TEXT,
  api_key_encrypted TEXT,
  panel_type TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.smm_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS smm_settings_select ON public.smm_settings;
CREATE POLICY smm_settings_select ON public.smm_settings
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS smm_settings_insert ON public.smm_settings;
CREATE POLICY smm_settings_insert ON public.smm_settings
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS smm_settings_update ON public.smm_settings;
CREATE POLICY smm_settings_update ON public.smm_settings
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS smm_settings_delete ON public.smm_settings;
CREATE POLICY smm_settings_delete ON public.smm_settings
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.smm_settings IS
  'SMM panel API config per account: base URL + AES-256-GCM-encrypted API key + optional panel type. Key is never returned by any read path.';

-- --- manual_orders -------------------------------------------
CREATE TABLE IF NOT EXISTS public.manual_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  service_name TEXT,
  service_link TEXT NOT NULL,
  service_type TEXT NOT NULL DEFAULT 'generic_url'
    CHECK (service_type IN ('tiktok_video', 'youtube_video', 'instagram_post', 'instagram_reel', 'facebook_post', 'facebook_page', 'generic_url')),
  status TEXT NOT NULL DEFAULT 'awaiting_order_id'
    CHECK (status IN ('awaiting_order_id', 'placed', 'pending', 'in_progress', 'processing', 'completed', 'partial', 'canceled')),
  panel_order_id TEXT,
  last_panel_status TEXT,
  last_checked_at TIMESTAMPTZ,
  last_progress_notified_at TIMESTAMPTZ,
  completion_notified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT manual_orders_one_per_order UNIQUE (order_id)
);

CREATE INDEX IF NOT EXISTS idx_manual_orders_account_id
  ON public.manual_orders(account_id);
CREATE INDEX IF NOT EXISTS idx_manual_orders_contact_id
  ON public.manual_orders(contact_id);
CREATE INDEX IF NOT EXISTS idx_manual_orders_status
  ON public.manual_orders(status);
CREATE INDEX IF NOT EXISTS idx_manual_orders_active_checks
  ON public.manual_orders(account_id, last_checked_at)
  WHERE status IN ('placed', 'pending', 'in_progress', 'processing')
    AND panel_order_id IS NOT NULL;

ALTER TABLE public.manual_orders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS manual_orders_select ON public.manual_orders;
CREATE POLICY manual_orders_select ON public.manual_orders
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS manual_orders_insert ON public.manual_orders;
CREATE POLICY manual_orders_insert ON public.manual_orders
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS manual_orders_update ON public.manual_orders;
CREATE POLICY manual_orders_update ON public.manual_orders
  FOR UPDATE USING (is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS manual_orders_delete ON public.manual_orders;
CREATE POLICY manual_orders_delete ON public.manual_orders
  FOR DELETE USING (is_account_member(account_id, 'agent'));

COMMENT ON TABLE public.manual_orders IS
  'Manual SMM-order queue: one entry per paid order whose customer sent a service link. Owner copies the link, places the panel order by hand, saves the panel Order ID; the status runner then monitors the panel.';

-- --- smm_status_checks ---------------------------------------
CREATE TABLE IF NOT EXISTS public.smm_status_checks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  manual_order_id UUID NOT NULL REFERENCES public.manual_orders(id) ON DELETE CASCADE,
  panel_order_id TEXT NOT NULL,
  raw_status TEXT,
  mapped_status TEXT
    CHECK (mapped_status IS NULL OR mapped_status IN ('pending', 'in_progress', 'processing', 'completed', 'partial', 'canceled')),
  notified BOOLEAN NOT NULL DEFAULT FALSE,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_smm_status_checks_account_id
  ON public.smm_status_checks(account_id);
CREATE INDEX IF NOT EXISTS idx_smm_status_checks_manual_order_id
  ON public.smm_status_checks(manual_order_id, checked_at DESC);

ALTER TABLE public.smm_status_checks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS smm_status_checks_select ON public.smm_status_checks;
CREATE POLICY smm_status_checks_select ON public.smm_status_checks
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS smm_status_checks_insert ON public.smm_status_checks;
CREATE POLICY smm_status_checks_insert ON public.smm_status_checks
  FOR INSERT WITH CHECK (is_account_member(account_id, 'agent'));

-- No UPDATE or DELETE policies: the status-check log is append-only.

COMMENT ON TABLE public.smm_status_checks IS
  'Append-only log of SMM panel status checks: raw + mapped panel status and whether a customer notification went out on that check. No update/delete policies — rows are never changed or removed.';

-- ============================================================
-- redeem_invitation guard: redefined in full (080 baseline + 16 new tables).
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
