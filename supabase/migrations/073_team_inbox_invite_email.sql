-- ============================================================
-- 073_team_inbox_invite_email.sql
--
-- Team inbox (feature 13): record who an invite was issued to.
-- `account_invitations.invited_email` is an optional addressee
-- email on the invitation row, shown in the Settings → Members
-- pending list so an admin can tell invites apart ("Sara" vs the
-- bare label). It is addressee metadata ONLY:
--
--   - No email is ever sent. wacrm has no email-sending setup
--     (no SMTP / Resend / provider anywhere in the codebase); the
--     invite is still delivered as a shareable link the admin
--     copies or sends via WhatsApp, exactly as before.
--   - It is NOT checked at redeem time. The redeem flow accepts
--     anyone holding the link, so an admin sharing the link on
--     WhatsApp (where the recipient signs up with any email)
--     keeps working. Enforcing a match would break that flow.
--
-- No new table, so the `redeem_invitation` guard needs no update:
-- it lists account-scoped TABLES, and this only adds a column to
-- the already-excluded `account_invitations` table.
--
-- Idempotent — safe to re-run (IF NOT EXISTS).
--
-- Code written against this column degrades gracefully before the
-- migration lands: POST /api/account/invitations retries the
-- insert without the column on Postgres 42703, and GET falls back
-- to the pre-073 column list the same way.
-- ============================================================

ALTER TABLE public.account_invitations
  ADD COLUMN IF NOT EXISTS invited_email TEXT;

COMMENT ON COLUMN public.account_invitations.invited_email IS
  'Optional addressee email recorded when an admin creates an invite (feature 13, team inbox). Addressee metadata only: no email is sent (wacrm has no email-sending setup) and the value is NOT checked at redeem time.';
