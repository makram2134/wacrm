-- ============================================================
-- 062_flow_media_audio.sql
--
-- Adds the audio MIME types Meta's WhatsApp Cloud API accepts on
-- outbound audio messages to the `flow-media` bucket so the Flows
-- builder's `send_media` node can send a voice note / audio file
-- (issue: audio support for the flow send_media node).
--
--   'audio/ogg'  — OGG encoded with the Opus codec. This is the ONLY
--                  format WhatsApp renders as a voice note
--                  (microphone icon + waveform); OGG/Vorbis is not
--                  supported by Meta.
--   'audio/mpeg' — MP3. Arrives as a plain audio file, not a voice note.
--   'audio/aac'  — AAC. Same.
--   'audio/mp4'  — MP4 audio (.m4a). Same.
--   'audio/amr'  — AMR. Same.
--
-- Same five types the `chat-media` bucket already allow-lists
-- (migration 023) for the inbox composer's voice notes, and the same
-- 16 MB cap (Meta's audio cap). Deliberately NOT included:
-- `audio/wav` and `audio/webm` — Meta rejects both at send time, so
-- allowing them into the bucket would only produce an upload that
-- later fails with a confusing 400 from Meta.
--
-- Nothing else changes: same bucket, same 16 MB limit, same public
-- reads / account-scoped write RLS from migrations 016 + 020.
--
-- Idempotent — safe to re-run (ON CONFLICT upsert, same pattern as
-- migrations 016 and 023).
-- ============================================================

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'flow-media',
  'flow-media',
  TRUE,
  16777216, -- 16 MB (Meta audio/video cap; documents/images fit under this)
  ARRAY[
    -- Images
    'image/png', 'image/jpeg', 'image/webp',
    -- Videos
    'video/mp4', 'video/3gpp',
    -- Documents
    'application/pdf',
    'application/vnd.ms-powerpoint',
    'application/msword',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'text/plain',
    -- Audio (voice notes / audio files) — only Meta-accepted outbound
    -- types. OGG must be Opus-encoded to render as a voice note.
    'audio/ogg',
    'audio/mpeg',
    'audio/aac',
    'audio/mp4',
    'audio/amr'
  ]
)
ON CONFLICT (id) DO UPDATE
SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;
