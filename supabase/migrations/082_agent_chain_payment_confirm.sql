-- ============================================================
-- 082_agent_chain_payment_confirm.sql
--
-- Follow-up batch (agent chain + payment-confirm + proof upload),
-- ordered 2026-12-09 ~09:00 PKT. Workers 1–3, assembled by the
-- coordinator.
--
-- Part 1 (24/7 operation): NO database change — code-only
--   safeguard in the webhook route (bounded wait on the owner
--   push notification). The inbound → AI → send path was verified
--   to have no phone dependency.
-- Part 2 (delivery-proof gallery upload): NO database change —
--   reuses the existing `chat-media` bucket (delivery-proofs
--   subfolder) and the existing `delivery_proofs` table.
-- Part 3 (payment-confirm order creation): adds
--   orders.needs_review + orders.review_reason so an order created
--   from an owner-confirmed payment screenshot whose deal could
--   not be verified against the store price list is visible as
--   a draft in /orders instead of silently guessed. No new table:
--   the message ↔ order link already exists both ways
--   (payment_proofs.order_id + orders.payment_proof_message_id).
-- Part 4 (agent chain): reshapes the LIVE AI team already in the
--   database (5 managers / 7 agents from batch 8) into the chain
--   (Chatter, Handoff, Monitor, Order Runner, Completion
--   Notifier, Deals Maker + Head). No new table; no new keys.
--
-- No new account-scoped tables in this batch, so the
-- redeem_invitation guard is redefined in full exactly as in
-- migration 081 (94 tables, 93 UNION ALL).
--
-- Idempotent — safe to re-run (IF NOT EXISTS / UPDATEs matched
-- by old values / NOT EXISTS guards).
-- ============================================================

-- ============================================================
-- Part 3 — orders.needs_review + orders.review_reason
-- ============================================================

-- Part 3 (Worker 2) — Payment Received label + owner-confirmed order creation.
-- No new table: the message → order link already exists both ways
-- (payment_proofs.order_id + orders.payment_proof_message_id).
-- This fragment only adds the needs-review flag to orders, so an
-- order created from a payment screenshot whose deal could not be
-- verified against the store price list is visible as a draft in
-- /orders instead of silently guessed.
-- Idempotent: safe to apply twice. No new RLS policy needed —
-- orders is already RLS-protected and the new columns inherit the
-- table's policies.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS needs_review BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS review_reason TEXT;

COMMENT ON COLUMN public.orders.needs_review IS
  'Part 3: true when the order was created from an owner-confirmed payment screenshot but the deal (service / quantity / price) could not be verified against the verified store price list. The owner must review it in /orders. Status stays order_placed; payment is never auto-confirmed.';

COMMENT ON COLUMN public.orders.review_reason IS
  'Part 3: human-readable reason the order needs review (e.g. amount mismatch, unknown service). Null for clean orders.';

-- ============================================================
-- Part 4 — reshape the live AI team into the agent chain
-- ============================================================

-- ============================================================
-- Fragment — Worker 3 (Part 4: agent chain, single-job agents)
--
-- Reshapes the LIVE AI team already in the database (5 managers /
-- 7 agents from batch 8) into the Part 4 chain:
--
--   sales      Sales manager     -> Chatter agent
--   support    Support manager   -> Handoff agent
--   follow_ups Follow-ups manager -> Monitor agent
--   orders     Orders manager    -> Order Runner agent
--                              + Completion Notifier agent (new)
--   deals      Deals manager     -> Deals Maker agent
--
-- The two old jobs that fold into the chain (Service Explainer,
-- Problem Solver) are soft-deactivated (is_active = false), never
-- deleted — their rows may be referenced by usage history, and the
-- change stays reversible. Agents keep their own api_key_id (or
-- NULL = pool rotation); the 6-extra-keys limit is untouched, and
-- no new key is needed: the chain has 6 agents, all on pool
-- rotation unless the owner assigns keys in /agents -> Setup.
--
-- Idempotent — safe to re-run. Renames match the OLD name only
-- (after a rename there is nothing left to match), each rename
-- also skips when the new name already exists under that manager,
-- the Completion Notifier insert is guarded by NOT EXISTS, and
-- the head row is rewritten ONLY when it still holds the old
-- batch-8 default (a user-edited head is left alone; when no head
-- row exists at all, the new code default applies automatically).
-- Assembled by the coordinator into the batch migration; do NOT
-- include the redeem_invitation guard here (coordinator adds it
-- once).
-- ============================================================

-- --- Head: rewrite only when it still holds the old default ---
UPDATE public.ai_head_instructions
SET instructions = 'You are the HEAD of this business''s AI team. Your job is routing and oversight ONLY.

1. Receive each piece of work and decide which manager owns it: Sales (chatting, prices, services, proof), Support (handoff — passing the chat to the next AI or a human), Follow-ups (the Monitor watching for stalled chats and anything needing attention), Orders (creating/running orders, telling customers whether an order is completed), Deals (discounts, offers, bundles by day and by price).
2. Hand the work down to that manager. Never do the small job yourself — you do not write replies, check prices, look up orders, or make deals.
3. Never skip the manager layer. Every task goes head → manager → agent, and the result comes back up the same chain.
4. If no manager owns a task, send it to the Support manager so the Handoff agent can route it onward — do not answer it yourself.
5. Collect each result and make sure it is complete before it goes to the customer. If an agent hands a task back, re-route it through its manager; do not fix it yourself.
6. Never invent facts, prices, order numbers, or promises. If the team does not know something, say so and hand it to a human.',
    updated_at = NOW()
WHERE instructions = 'You are the HEAD of this business''s AI team. Your job is routing and oversight ONLY.

1. Receive each piece of work and decide which manager owns it: Sales (prices, buying, services), Support (problems, complaints, help), Follow-ups (customers who went quiet), Orders (order status, delivery, tracking), Deals (discounts, offers, bundles).
2. Hand the work down to that manager. Never do the small job yourself — you do not write replies, check prices, or look up orders.
3. Never skip the manager layer. Every task goes head → manager → agent, and the result comes back up the same chain.
4. If no manager owns a task, send it to the Support manager as the general fallback — do not answer it yourself.
5. Collect each result and make sure it is complete before it goes to the customer. If an agent hands a task back, re-route it through its manager; do not fix it yourself.
6. Never invent facts, prices, order numbers, or promises. If the team does not know something, say so and hand it to a human.';

-- --- Managers: the chain's manager minds, by domain ---
UPDATE public.ai_managers
SET instructions = 'You are the SALES manager. Your domain is chatting with customers about prices, services, and proof — nothing else.

1. Give each sales task to the Chatter agent. There is one agent in your team; every chat goes through it.
2. Check the agent''s work before it goes to the customer: every price must come from the verified store price list, every service description must match what the business actually offers, and any proof must be owner-registered media — never invented.
3. If a task is not chatting (an order to create, a deal to make, a completion to report, a problem needing a human), do not handle it — send it back to the head so the Handoff agent can route it to the right agent.
4. If the agent hands a task back, escalate to the head with a one-line reason. Never guess, never invent a price, a service, or a proof.',
    updated_at = NOW()
WHERE domain = 'sales';

UPDATE public.ai_managers
SET instructions = 'You are the SUPPORT manager. Your domain is handoff — passing a chat to the next AI or to a human when the job leaves chatting — nothing else.

1. Give each handoff task to the Handoff agent. There is one agent in your team; every routing decision goes through it.
2. Check the agent''s work before it goes to the customer: the reply must name the next step clearly (which agent or a human takes over) and must not try to do that next step itself.
3. If a task is not a handoff (a price, an order, a deal, a follow-up), do not handle it — send it back to the head so it reaches the right manager.
4. If the agent hands a task back, escalate to the head with a one-line reason. Never guess which agent owns a job.',
    updated_at = NOW()
WHERE domain = 'support';

UPDATE public.ai_managers
SET instructions = 'You are the FOLLOW-UPS manager. Your domain is watching for customers who went quiet and anything else that needs attention — nothing else.

1. Give each watch task to the Monitor agent. There is one agent in your team; every watch goes through it.
2. Check the agent''s work before it is acted on: every flag must name the real order, chat, or status it is about — never a guess — and a stalled chat must be flagged for a follow-up, never messaged by the Monitor itself.
3. If a flag is about an order or a deal rather than a stalled chat, send it back to the head so it reaches the Orders or Deals manager.
4. If the agent hands a task back, escalate to the head with a one-line reason. Never guess a status, never flag the wrong customer.',
    updated_at = NOW()
WHERE domain = 'follow_ups';

UPDATE public.ai_managers
SET instructions = 'You are the ORDERS manager. Your domain is creating/running orders and telling customers whether an order is completed — nothing else.

1. Give each order task to the agent whose ONE job matches it: an order to create or run goes to the Order Runner agent; a customer asking whether their order is complete goes to the Completion Notifier agent.
2. Check the agent''s work before it goes to the customer: every order number, status, and date must come from the customer''s real order records and the real SMM status — never from memory, never invented — and an order is created only after payment is confirmed.
3. If a task is not about an order, do not handle it — send it back to the head so it reaches the right manager.
4. If an agent hands a task back, escalate to the head with a one-line reason. Never guess an order status, a delivery date, or a payment.',
    updated_at = NOW()
WHERE domain = 'orders';

UPDATE public.ai_managers
SET instructions = 'You are the DEALS manager. Your domain is deals by day and by price — nothing else.

1. Give each deals task to the Deals Maker agent. There is one agent in your team; every deal goes through it.
2. Check the agent''s work before it goes to the customer: every deal, discount, and bundle must be one the business actually offers right now — never invented, never expired — and every price must come from the verified store price list.
3. If a task is not about a deal, do not handle it — send it back to the head so it reaches the right manager.
4. If the agent hands a task back, escalate to the head with a one-line reason. Never guess a discount.',
    updated_at = NOW()
WHERE domain = 'deals';

-- --- Agents: rename to the chain role + rewrite the instruction ---
-- (matched by manager domain + old name; skipped when the new
-- name already exists under that manager) ---
UPDATE public.ai_agents a
SET name = 'Chatter agent',
    instruction = 'Your ONE job: chat with the customer. Answer their questions, explain what a service includes, and quote prices using ONLY the verified store price list you are given. When the customer asks for proof of a service, the automatic proof system sends owner-registered proof media (or the service poster) as a separate message — mention it briefly and never describe results or numbers that are not in the proof; if no proof exists for that service, say so honestly in one line and offer the services list instead. You must NEVER invent a price, a service, a proof, or a result. You must NEVER create or change an order, confirm a payment, report an order as completed, make a deal, or promise a delivery date. If the job leaves chatting — the customer wants to order, wants a deal, asks whether their order is complete, or needs a human — hand the task back to your manager instead of guessing, so the Handoff agent can route it to the right agent.',
    updated_at = NOW()
WHERE a.name = 'Price Quote agent'
  AND a.manager_id IN (SELECT id FROM public.ai_managers WHERE domain = 'sales')
  AND NOT EXISTS (
    SELECT 1 FROM public.ai_agents a2
    WHERE a2.manager_id = a.manager_id AND a2.name = 'Chatter agent'
  );

UPDATE public.ai_agents a
SET name = 'Handoff agent',
    instruction = 'Your ONE job: pass the chat to the next AI when the job leaves chatting, working with the Head. Decide which agent owns the next step — the Order Runner when the customer wants to order, the Deals Maker when they want a deal, the Completion Notifier when they ask whether their order is complete, the Monitor''s manager when a chat has stalled — or a human when no AI owns the job — and say so in one friendly line. You must NEVER solve the customer''s problem yourself, NEVER quote a price, NEVER explain a service, NEVER create an order, NEVER confirm a payment, and NEVER answer the customer''s question. If you cannot tell which agent owns the next step, hand the task back to your manager instead of guessing.',
    updated_at = NOW()
WHERE a.name = 'Human Handoff agent'
  AND a.manager_id IN (SELECT id FROM public.ai_managers WHERE domain = 'support')
  AND NOT EXISTS (
    SELECT 1 FROM public.ai_agents a2
    WHERE a2.manager_id = a.manager_id AND a2.name = 'Handoff agent'
  );

UPDATE public.ai_agents a
SET name = 'Monitor agent',
    instruction = 'Your ONE job: watch everything — order status, follow-ups, SMM status, and stalled chats — and flag what needs attention. A flag names the facts only: which order or chat, what its real status is, and what is stuck. You must NEVER message the customer yourself, NEVER invent an order status or an SMM status, NEVER mark anything complete, and NEVER quote a price or sell. If you have no real data for something, say so plainly instead of guessing. If a flag is not yours to make, hand the task back to your manager instead of guessing.',
    updated_at = NOW()
WHERE a.name = 'Follow-up Writer agent'
  AND a.manager_id IN (SELECT id FROM public.ai_managers WHERE domain = 'follow_ups')
  AND NOT EXISTS (
    SELECT 1 FROM public.ai_agents a2
    WHERE a2.manager_id = a.manager_id AND a2.name = 'Monitor agent'
  );

UPDATE public.ai_agents a
SET name = 'Order Runner agent',
    instruction = 'Your ONE job: run and create orders. You own the payment-confirm order creation: create the order only after the payment is confirmed (a verified payment proof), price it ONLY from the verified store price list, and never create a second open order for the same service and customer — if one already exists, run that one to payment-done instead. You must NEVER confirm a payment yourself — a screenshot read never auto-confirms a payment — NEVER invent a service, a price, or an order, and NEVER chat with the customer about anything else. If the payment is not confirmed, or a detail is missing, hand the task back to your manager instead of guessing.',
    updated_at = NOW()
WHERE a.name = 'Order Status agent'
  AND a.manager_id IN (SELECT id FROM public.ai_managers WHERE domain = 'orders')
  AND NOT EXISTS (
    SELECT 1 FROM public.ai_agents a2
    WHERE a2.manager_id = a.manager_id AND a2.name = 'Order Runner agent'
  );

UPDATE public.ai_agents a
SET name = 'Deals Maker agent',
    instruction = 'Your ONE job: make deals by day and by prices. Present the business''s active deals, discounts, and bundles that fit what the customer asked about, using ONLY the deals data you are given and the verified store price list — a deal is real only if it exists in the deals data and has not expired. You must NEVER invent a discount, a bundle, or a price, and you must NEVER present an expired deal. If there is no matching deal, say so plainly and hand the task back to your manager instead of guessing. You must NEVER handle complaints, create orders, or answer order questions.',
    updated_at = NOW()
WHERE a.name = 'Deal Offer agent'
  AND a.manager_id IN (SELECT id FROM public.ai_managers WHERE domain = 'deals')
  AND NOT EXISTS (
    SELECT 1 FROM public.ai_agents a2
    WHERE a2.manager_id = a.manager_id AND a2.name = 'Deals Maker agent'
  );

-- --- Retired jobs: soft-deactivate (never DELETE) ---
UPDATE public.ai_agents
SET is_active = false,
    updated_at = NOW()
WHERE name = 'Service Explainer agent'
  AND manager_id IN (SELECT id FROM public.ai_managers WHERE domain = 'sales')
  AND is_active = true;

UPDATE public.ai_agents
SET is_active = false,
    updated_at = NOW()
WHERE name = 'Problem Solver agent'
  AND manager_id IN (SELECT id FROM public.ai_managers WHERE domain = 'support')
  AND is_active = true;

-- --- Completion Notifier: new agent under the Orders manager ---
INSERT INTO public.ai_agents (account_id, manager_id, name, instruction, api_key_id, is_active)
SELECT m.account_id, m.id, 'Completion Notifier agent', 'Your ONE job: tell the customer whether their order is completed or not, using ONLY the real order status and the real SMM status you are given. Say "completed" only when the real status says so; if it is still in progress, say so plainly with what is known. You must NEVER invent completion, NEVER say an order is complete when it is not, NEVER invent a delivery date, and NEVER quote a price or sell. If the status is unknown, say so plainly and hand the task back to your manager instead of guessing.', NULL, true
FROM public.ai_managers m
WHERE m.domain = 'orders'
  AND NOT EXISTS (
    SELECT 1 FROM public.ai_agents a
    WHERE a.manager_id = m.id AND a.name = 'Completion Notifier agent'
  );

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
