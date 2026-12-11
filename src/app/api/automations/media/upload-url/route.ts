import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import {
  AUTOMATION_VIDEO_MIME_TYPES,
  AUTOMATION_VIDEO_UPLOAD_MAX_BYTES,
  WHATSAPP_VIDEO_MAX_BYTES,
} from '@/lib/automations/media-plan';
import { buildMediaPath } from '@/lib/storage/upload-media';

const AUTOMATION_MEDIA_BUCKET = 'automation-media';

interface UploadRequestBody {
  filename?: unknown;
  size?: unknown;
  mimeType?: unknown;
}

function mimeForFilename(filename: string): string | null {
  if (/\.mp4$/i.test(filename)) return 'video/mp4';
  if (/\.3gp$/i.test(filename)) return 'video/3gpp';
  return null;
}

/**
 * The dedicated bucket keeps automation videos from widening the shared
 * chat/flow buckets. Migration 086 creates it with account RLS; this
 * runtime check also provisions/repairs it on deployments where that
 * migration has not been applied yet. Uploads themselves use a
 * short-lived signed URL, so the browser/WebView sends bytes directly
 * to Supabase Storage and never through Vercel's request-body limit.
 *
 * The bucket limit is the current Supabase plan's verified 50 MiB
 * ceiling, not WhatsApp's 100 MB document ceiling: the project rejects
 * larger bucket limits outright (checked live 2026-12-11).
 */
async function ensureAutomationMediaBucket() {
  const admin = supabaseAdmin();
  const options = {
    public: true,
    fileSizeLimit: AUTOMATION_VIDEO_UPLOAD_MAX_BYTES,
    allowedMimeTypes: [...AUTOMATION_VIDEO_MIME_TYPES],
  };

  const { data: bucket } = await admin.storage.getBucket(
    AUTOMATION_MEDIA_BUCKET
  );

  if (!bucket) {
    const { error } = await admin.storage.createBucket(
      AUTOMATION_MEDIA_BUCKET,
      options
    );
    if (error) {
      // A concurrent first upload may have created it after our lookup.
      const { data: raced } = await admin.storage.getBucket(
        AUTOMATION_MEDIA_BUCKET
      );
      if (!raced) throw new Error(error.message);
    }
    return admin;
  }

  const mimeTypes = bucket.allowed_mime_types ?? [];
  const needsUpdate =
    !bucket.public ||
    (bucket.file_size_limit ?? 0) < AUTOMATION_VIDEO_UPLOAD_MAX_BYTES ||
    AUTOMATION_VIDEO_MIME_TYPES.some((mime) => !mimeTypes.includes(mime));

  if (needsUpdate) {
    const { error } = await admin.storage.updateBucket(
      AUTOMATION_MEDIA_BUCKET,
      options
    );
    if (error) throw new Error(error.message);
  }

  return admin;
}

export async function POST(request: Request) {
  try {
    const { accountId } = await requireRole('agent');
    const body = (await request
      .json()
      .catch(() => null)) as UploadRequestBody | null;
    const filename =
      typeof body?.filename === 'string' ? body.filename.trim() : '';
    const size = body?.size;
    const suppliedMime =
      typeof body?.mimeType === 'string'
        ? body.mimeType.trim().toLowerCase()
        : '';
    const mimeType = suppliedMime || mimeForFilename(filename) || '';

    if (!filename || filename.length > 255) {
      return NextResponse.json(
        { error: 'Video file select karein.' },
        { status: 400 }
      );
    }
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
      return NextResponse.json(
        { error: 'Video size sahi nahi hai.' },
        { status: 400 }
      );
    }
    if (size > AUTOMATION_VIDEO_UPLOAD_MAX_BYTES) {
      return NextResponse.json(
        {
          error:
            'Video 50 MB se bari hai. Abhi storage plan ki limit 50 MB hai (WhatsApp document 100 MB tak ja sakta hai, lekin file pehle storage mein upload hoti hai); chhoti video select karein.',
        },
        { status: 400 }
      );
    }
    if (
      !AUTOMATION_VIDEO_MIME_TYPES.includes(
        mimeType as (typeof AUTOMATION_VIDEO_MIME_TYPES)[number]
      ) ||
      mimeForFilename(filename) !== mimeType
    ) {
      return NextResponse.json(
        { error: 'Sirf MP4 ya 3GP video select karein.' },
        { status: 400 }
      );
    }

    const admin = await ensureAutomationMediaBucket();
    const path = buildMediaPath(
      accountId,
      filename,
      Date.now(),
      'automation-videos'
    );
    const { data, error } = await admin.storage
      .from(AUTOMATION_MEDIA_BUCKET)
      .createSignedUploadUrl(path);
    if (error || !data?.signedUrl) {
      return NextResponse.json(
        { error: error?.message ?? 'Upload URL nahi ban saka.' },
        { status: 500 }
      );
    }

    const publicUrl = admin.storage
      .from(AUTOMATION_MEDIA_BUCKET)
      .getPublicUrl(path).data.publicUrl;

    return NextResponse.json({
      bucket: AUTOMATION_MEDIA_BUCKET,
      path,
      signedUrl: data.signedUrl,
      publicUrl,
      maxBytes: AUTOMATION_VIDEO_UPLOAD_MAX_BYTES,
      deliveryKind: size > WHATSAPP_VIDEO_MAX_BYTES ? 'document' : 'video',
    });
  } catch (err) {
    if (
      err instanceof Error &&
      !('status' in err) &&
      err.message &&
      !/unauthorized|forbidden|role|linked/i.test(err.message)
    ) {
      console.error('[automations/media/upload-url] failed:', err.message);
      return NextResponse.json(
        { error: `Video upload tayyar nahi ho saka: ${err.message}` },
        { status: 500 }
      );
    }
    return toErrorResponse(err);
  }
}
