'use client';

import { useEffect, useRef, useState } from 'react';
import { FileVideo, Loader2, Trash2, Upload } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import {
  AUTOMATION_VIDEO_UPLOAD_MAX_BYTES,
  formatMediaSize,
  resolveMediaSendPlan,
} from '@/lib/automations/media-plan';

interface SignedUploadResponse {
  signedUrl?: string;
  publicUrl?: string;
  error?: string;
}

function mimeForFile(file: File): string {
  if (file.type) return file.type.toLowerCase();
  if (/\.mp4$/i.test(file.name)) return 'video/mp4';
  if (/\.3gp$/i.test(file.name)) return 'video/3gpp';
  return '';
}

function formatDuration(seconds: unknown): string | null {
  if (
    typeof seconds !== 'number' ||
    !Number.isFinite(seconds) ||
    seconds <= 0
  ) {
    return null;
  }
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

async function readDuration(file: File): Promise<number | undefined> {
  const url = URL.createObjectURL(file);
  try {
    return await new Promise<number | undefined>((resolve) => {
      const video = document.createElement('video');
      video.preload = 'metadata';
      video.onloadedmetadata = () =>
        resolve(Number.isFinite(video.duration) ? video.duration : undefined);
      video.onerror = () => resolve(undefined);
      video.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

function uploadWithProgress(
  signedUrl: string,
  file: File,
  onProgress: (percent: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const form = new FormData();
    // Match @supabase/storage-js uploadToSignedUrl's multipart shape,
    // while using XHR because fetch has no upload-progress events.
    form.append('cacheControl', '3600');
    form.append('', file);

    xhr.open('PUT', signedUrl);
    xhr.setRequestHeader('x-upsert', 'false');
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (anonKey) xhr.setRequestHeader('apikey', anonKey);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onProgress(
          Math.min(100, Math.round((event.loaded / event.total) * 100))
        );
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(100);
        resolve();
        return;
      }
      let message = `Upload fail ho gaya (HTTP ${xhr.status}).`;
      try {
        const parsed = JSON.parse(xhr.responseText) as {
          message?: string;
          error?: string;
        };
        message = parsed.message || parsed.error || message;
      } catch {
        // Keep the status-based message.
      }
      reject(new Error(message));
    };
    xhr.onerror = () =>
      reject(new Error('Network error — video upload nahi ho saka.'));
    xhr.onabort = () => reject(new Error('Video upload cancel ho gaya.'));
    xhr.send(form);
  });
}

export function AutomationVideoFields({
  cfg,
  set,
}: {
  cfg: Record<string, unknown>;
  set: (patch: Record<string, unknown>) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [localPreviewUrl, setLocalPreviewUrl] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (localPreviewUrl) URL.revokeObjectURL(localPreviewUrl);
    };
  }, [localPreviewUrl]);

  const mediaUrl = typeof cfg.media_url === 'string' ? cfg.media_url : '';
  const filename = typeof cfg.filename === 'string' ? cfg.filename : '';
  const size =
    typeof cfg.media_size_bytes === 'number' ? cfg.media_size_bytes : undefined;
  const duration = formatDuration(cfg.media_duration_seconds);
  const caption = typeof cfg.caption === 'string' ? cfg.caption : '';
  const plan = resolveMediaSendPlan({
    media_type: 'video',
    media_url: mediaUrl,
    filename,
    media_size_bytes: size,
    media_mime_type:
      typeof cfg.media_mime_type === 'string' ? cfg.media_mime_type : undefined,
  });

  async function handleFile(file: File) {
    const mimeType = mimeForFile(file);
    if (!['video/mp4', 'video/3gpp'].includes(mimeType)) {
      toast.error('Sirf MP4 ya 3GP video select karein.');
      return;
    }
    if (file.size > AUTOMATION_VIDEO_UPLOAD_MAX_BYTES) {
      toast.error(
        `Video ${formatMediaSize(file.size)} hai. Abhi storage plan ki limit 50 MB hai (WhatsApp document 100 MB tak ja sakta hai, lekin file pehle storage mein upload hoti hai); chhoti video select karein.`
      );
      return;
    }

    setUploading(true);
    setProgress(0);
    const preview = URL.createObjectURL(file);
    setLocalPreviewUrl(preview);
    try {
      const [durationSeconds, signRes] = await Promise.all([
        readDuration(file),
        fetch('/api/automations/media/upload-url', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            filename: file.name,
            size: file.size,
            mimeType,
          }),
        }),
      ]);
      const signed = (await signRes
        .json()
        .catch(() => ({}))) as SignedUploadResponse;
      if (!signRes.ok || !signed.signedUrl || !signed.publicUrl) {
        throw new Error(signed.error || 'Video upload tayyar nahi ho saka.');
      }

      await uploadWithProgress(signed.signedUrl, file, setProgress);
      set({
        media_type: 'video',
        media_url: signed.publicUrl,
        filename: file.name,
        media_size_bytes: file.size,
        media_mime_type: mimeType,
        media_duration_seconds: durationSeconds,
      });
      toast.success('Video upload ho gayi.');
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Video upload fail ho gaya.'
      );
    } finally {
      setUploading(false);
    }
  }

  function clearVideo() {
    set({
      media_url: '',
      filename: '',
      media_size_bytes: undefined,
      media_mime_type: undefined,
      media_duration_seconds: undefined,
    });
    setLocalPreviewUrl(null);
    setProgress(0);
  }

  return (
    <div className="space-y-3">
      <div>
        <label className="text-muted-foreground mb-1 block text-xs font-medium">
          Gallery se video select karein (MP4/3GP, max 50 MB)
        </label>
        <input
          ref={inputRef}
          type="file"
          accept="video/mp4,video/3gpp,.mp4,.3gp"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void handleFile(file);
            event.target.value = '';
          }}
        />
        <Button
          type="button"
          variant="outline"
          className="w-full"
          disabled={uploading}
          onClick={() => inputRef.current?.click()}
        >
          {uploading ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <Upload className="mr-2 h-4 w-4" />
          )}
          {uploading
            ? `Video upload ho rahi hai… ${progress}%`
            : mediaUrl
              ? 'Gallery se doosri video select karein'
              : 'Gallery se video select karein'}
        </Button>
        {uploading && (
          <div
            className="bg-muted mt-2 h-2 overflow-hidden rounded-full"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress}
          >
            <div
              className="bg-primary h-full transition-[width]"
              style={{ width: `${progress}%` }}
            />
          </div>
        )}
      </div>

      {(localPreviewUrl || mediaUrl) && (
        <div className="border-border bg-muted/50 space-y-2 rounded-md border p-3">
          <video
            src={localPreviewUrl || mediaUrl}
            controls
            preload="metadata"
            className="max-h-64 w-full rounded-md bg-black"
          />
          <div className="flex items-start gap-2 text-xs">
            <FileVideo className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">
                {filename || mediaUrl.split('/').pop() || 'Video'}
              </div>
              <div className="text-muted-foreground">
                {size !== undefined
                  ? formatMediaSize(size)
                  : 'Size maloom nahi'}
                {duration ? ` • ${duration}` : ''}
              </div>
              {plan.ok ? (
                <div className="text-foreground mt-1 font-medium">
                  {plan.kind === 'document'
                    ? '16 MB se bari hai — WhatsApp par document/file ban kar jayegi, description saath jayegi.'
                    : 'WhatsApp par video message ban kar jayegi, description saath jayegi.'}
                </div>
              ) : (
                <div className="text-destructive mt-1 font-medium">
                  {plan.message}
                </div>
              )}
            </div>
            {mediaUrl && !uploading && (
              <button
                type="button"
                onClick={clearVideo}
                className="text-muted-foreground hover:bg-muted hover:text-foreground rounded p-1"
                aria-label="Video remove karein"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      )}

      <div>
        <label className="text-muted-foreground mb-1 block text-xs font-medium">
          Description / caption
        </label>
        <Textarea
          value={caption}
          maxLength={1024}
          onChange={(event) => set({ caption: event.target.value })}
          placeholder="Video ke saath ye description jayegi…"
          className="bg-muted text-foreground min-h-24"
        />
        <div className="text-muted-foreground mt-1 text-right text-[11px]">
          {caption.length}/1024
        </div>
      </div>

      <details>
        <summary className="text-muted-foreground cursor-pointer text-xs">
          Ya video ka URL paste karein
        </summary>
        <Input
          value={mediaUrl}
          onChange={(event) =>
            set({
              media_url: event.target.value,
              filename: '',
              media_size_bytes: undefined,
              media_mime_type: undefined,
              media_duration_seconds: undefined,
            })
          }
          placeholder="https://…/video.mp4"
          className="bg-muted text-foreground mt-2"
        />
        <p className="text-muted-foreground mt-1 text-[11px]">
          URL wali video ka size system ko maloom nahi hota; gallery upload par
          16 MB wala rule khud lag jata hai (16 MB tak video message, us se
          bari document/file).
        </p>
      </details>
    </div>
  );
}
