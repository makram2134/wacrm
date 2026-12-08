-- ============================================================
-- 079_tts_male_voice.sql
--
-- TTS voice reply: add a `voice` column to voice_settings so the
-- Gemini voice can be changed without code. NULL means the code
-- default (Fenrir, deep male); a saved value (e.g. Charon) is
-- used instead. The provider stays in `tts_provider` ('gemini').
--
-- No new tables, so the redeem_invitation guard is unchanged
-- (voice_settings was already covered in migration 077).
--
-- Idempotent — safe to re-run (IF NOT EXISTS).
-- ============================================================

ALTER TABLE public.voice_settings
  ADD COLUMN IF NOT EXISTS voice TEXT;

COMMENT ON COLUMN public.voice_settings.voice IS
  'TTS voice reply: Gemini prebuilt voice name (e.g. Fenrir, Charon). NULL means the code default (Fenrir, deep male).';
