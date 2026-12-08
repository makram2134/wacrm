-- ============================================================
-- 067_contact_blocked.sql
-- Block a contact (Meta Block Users API + local flag).
--
-- `contacts.is_blocked` is the local record of a Meta block: set when
-- the business blocks the contact through wacrm, cleared on unblock.
-- Meta is the source of truth for delivery (a blocked user cannot
-- message the business at all), the flag drives the UI (Blocked badge,
-- Block/Unblock toggle) and guards the bot from replying if a message
-- somehow still arrives. Default false; existing contacts unaffected.
-- ============================================================

ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN NOT NULL DEFAULT false;
