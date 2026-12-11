import type { SendMediaStepConfig } from '@/types';

/** WhatsApp video-message ceiling used throughout the codebase. */
export const WHATSAPP_VIDEO_MAX_BYTES = 16 * 1024 * 1024;

/**
 * WhatsApp document ceiling. Meta documents this as 100 MB; use the
 * decimal interpretation so the boundary is safe under either reading.
 */
export const WHATSAPP_DOCUMENT_MAX_BYTES = 100_000_000;

/**
 * Gallery-upload ceiling on the current Supabase plan. Verified live on
 * 2026-12-11: the project rejects bucket limits above 50 MiB
 * (52,428,800 bytes), and a signed upload of exactly 50 MiB succeeded.
 * WhatsApp itself would accept a document up to 100 MB, but the file
 * first has to live in storage, so uploads are capped here. URL-based
 * media with known size still resolves against the 100 MB send ceiling.
 */
export const AUTOMATION_VIDEO_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

export const AUTOMATION_VIDEO_MIME_TYPES = ['video/mp4', 'video/3gpp'] as const;

export type MediaSendPlan =
  | {
      ok: true;
      kind: SendMediaStepConfig['media_type'];
      filename?: string;
      /** True when an authored video must travel as a document file. */
      downgradedToDocument: boolean;
    }
  | {
      ok: false;
      field: 'media_size_bytes' | 'media_mime_type';
      message: string;
    };

function filenameFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const name = new URL(url).pathname.split('/').filter(Boolean).pop();
    return name ? decodeURIComponent(name) : undefined;
  } catch {
    return undefined;
  }
}

function videoFilename(cfg: Partial<SendMediaStepConfig>): string {
  const raw =
    cfg.filename?.trim() || filenameFromUrl(cfg.media_url) || 'video.mp4';
  const safe = raw.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120) || 'video.mp4';
  if (/\.(mp4|3gp)$/i.test(safe)) return safe;
  const ext = cfg.media_mime_type === 'video/3gpp' ? '3gp' : 'mp4';
  return `${safe.replace(/\.[^.]+$/, '')}.${ext}`;
}

/**
 * Resolve how an automation media step will actually be delivered.
 *
 * `media_type: 'video'` remains the authored intent. A gallery video up
 * to 16 MiB is a real WhatsApp video message; a larger MP4/3GP up to
 * 100 MB is sent as a document with the same caption. Anything larger
 * is rejected before Meta is called. Legacy URL-only steps have no size
 * metadata and keep their previous behaviour.
 */
export function resolveMediaSendPlan(
  cfg: Partial<SendMediaStepConfig>
): MediaSendPlan {
  const size = cfg.media_size_bytes;
  if (
    size !== undefined &&
    (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)
  ) {
    return {
      ok: false,
      field: 'media_size_bytes',
      message: 'media size must be a non-negative whole number of bytes',
    };
  }

  if (
    cfg.media_type === 'video' &&
    cfg.media_mime_type &&
    !AUTOMATION_VIDEO_MIME_TYPES.includes(
      cfg.media_mime_type as (typeof AUTOMATION_VIDEO_MIME_TYPES)[number]
    )
  ) {
    return {
      ok: false,
      field: 'media_mime_type',
      message: 'WhatsApp video must be MP4 or 3GP',
    };
  }

  if (
    (cfg.media_type === 'video' || cfg.media_type === 'document') &&
    size !== undefined &&
    size > WHATSAPP_DOCUMENT_MAX_BYTES
  ) {
    return {
      ok: false,
      field: 'media_size_bytes',
      message:
        'file 100 MB se bari hai; WhatsApp par video ya document 100 MB se zyada nahi ja sakta',
    };
  }

  if (
    cfg.media_type === 'video' &&
    size !== undefined &&
    size > WHATSAPP_VIDEO_MAX_BYTES
  ) {
    return {
      ok: true,
      kind: 'document',
      filename: videoFilename(cfg),
      downgradedToDocument: true,
    };
  }

  return {
    ok: true,
    kind: cfg.media_type as SendMediaStepConfig['media_type'],
    filename: cfg.filename,
    downgradedToDocument: false,
  };
}

export function formatMediaSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1000 / 1000).toFixed(1)} MB`;
}
