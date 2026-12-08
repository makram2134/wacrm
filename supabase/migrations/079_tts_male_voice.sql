-- ============================================================
-- 079_tts_male_voice.sql
--
-- TTS voice reply: add a `voice` column to voice_settings so the
-- Gemini voice can be changed without code. NULL means the code
-- default (Fenrir, deep male); a saved value (e.g. Charon) is
-- used instead. The provider stays in `tts_provider` ('gemini').
--
-- Then enable TTS with the male voice for every existing account:
-- the user ordered a male voice in TTS, and nothing in the app
-- writes tts_enabled/tts_provider (there is no settings UI for
-- them), so without this seed the feature would stay off and keep
-- answering tts_not_configured. The agent can still turn it off
-- per account afterwards; this only sets the initial state.
--
-- No new tables, so the redeem_invitation guard is unchanged
-- (voice_settings was already covered in migration 077).
--
-- Idempotent — safe to re-run (IF NOT EXISTS / ON CONFLICT).
-- ============================================================

ALTER TABLE public.voice_settings
  ADD COLUMN IF NOT EXISTS voice TEXT;

COMMENT ON COLUMN public.voice_settings.voice IS
  'TTS voice reply: Gemini prebuilt voice name (e.g. Fenrir, Charon). NULL means the code default (Fenrir, deep male).';

INSERT INTO public.voice_settings
  (account_id, tts_enabled, tts_provider, voice)
SELECT id, true, 'gemini', 'Fenrir'
FROM public.accounts
ON CONFLICT (account_id) DO UPDATE SET
  tts_enabled = EXCLUDED.tts_enabled,
  tts_provider = EXCLUDED.tts_provider,
  voice = EXCLUDED.voice;
