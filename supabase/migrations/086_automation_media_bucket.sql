-- ============================================================
-- 086_automation_media_bucket.sql
--
-- Dedicated bucket for keyword-automation gallery videos.
--
-- WhatsApp delivery rules implemented by the app:
--   * MP4/3GP up to 16 MiB  -> real video message + description
--   * MP4/3GP over 16 MiB   -> document + description
-- WhatsApp would accept a document up to 100 MB, but the current
-- Supabase plan caps a single stored file at 50 MiB (verified live
-- 2026-12-11: larger bucket limits are rejected outright), so gallery
-- uploads are limited to 50 MiB until the plan is upgraded.
--
-- A separate bucket avoids widening the shared chat-media/flow-media
-- buckets (both intentionally capped at 16 MiB). This bucket accepts
-- only WhatsApp video MIME types, is public-read so Meta can fetch the
-- file, and writes are account-scoped by the first path segment:
--   automation-media/account-<account_id>/automation-videos/<file>
--
-- The browser/WebView uploads directly to Supabase Storage with a
-- short-lived signed URL minted by an authenticated API route, so the
-- file never passes through Vercel's request-body limit. The Supabase
-- project's global storage limit still takes precedence over this
-- bucket limit.
--
-- Idempotent — safe to re-run.
-- ============================================================

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'automation-media',
  'automation-media',
  TRUE,
  52428800, -- 50 MiB (current Supabase plan's verified per-file ceiling)
  ARRAY['video/mp4', 'video/3gpp']
)
ON CONFLICT (id) DO UPDATE
SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS "Automation media is publicly readable" ON storage.objects;
CREATE POLICY "Automation media is publicly readable"
  ON storage.objects FOR SELECT
  USING (bucket_id = 'automation-media');

DROP POLICY IF EXISTS "Members can upload automation media" ON storage.objects;
CREATE POLICY "Members can upload automation media"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'automation-media'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
    )
  );

DROP POLICY IF EXISTS "Members can update automation media" ON storage.objects;
CREATE POLICY "Members can update automation media"
  ON storage.objects FOR UPDATE
  USING (
    bucket_id = 'automation-media'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
    )
  );

DROP POLICY IF EXISTS "Members can delete automation media" ON storage.objects;
CREATE POLICY "Members can delete automation media"
  ON storage.objects FOR DELETE
  USING (
    bucket_id = 'automation-media'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
    )
  );
