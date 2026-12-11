import { describe, expect, it } from 'vitest';
import {
  WHATSAPP_DOCUMENT_MAX_BYTES,
  WHATSAPP_VIDEO_MAX_BYTES,
  resolveMediaSendPlan,
} from './media-plan';

describe('resolveMediaSendPlan', () => {
  it('sends a video at exactly 16 MiB as a video message', () => {
    expect(
      resolveMediaSendPlan({
        media_type: 'video',
        media_url: 'https://example.com/clip.mp4',
        media_size_bytes: WHATSAPP_VIDEO_MAX_BYTES,
        media_mime_type: 'video/mp4',
        filename: 'clip.mp4',
      })
    ).toMatchObject({ ok: true, kind: 'video', downgradedToDocument: false });
  });

  it('sends a video above 16 MiB as a document with filename', () => {
    expect(
      resolveMediaSendPlan({
        media_type: 'video',
        media_url: 'https://example.com/storage/123-clip.mp4',
        media_size_bytes: WHATSAPP_VIDEO_MAX_BYTES + 1,
        media_mime_type: 'video/mp4',
        filename: 'My Clip.mp4',
      })
    ).toEqual({
      ok: true,
      kind: 'document',
      filename: 'My Clip.mp4',
      downgradedToDocument: true,
    });
  });

  it('allows exactly 100 MB as a document and rejects one byte more', () => {
    expect(
      resolveMediaSendPlan({
        media_type: 'video',
        media_url: 'https://example.com/clip.mp4',
        media_size_bytes: WHATSAPP_DOCUMENT_MAX_BYTES,
      })
    ).toMatchObject({ ok: true, kind: 'document' });

    expect(
      resolveMediaSendPlan({
        media_type: 'video',
        media_url: 'https://example.com/clip.mp4',
        media_size_bytes: WHATSAPP_DOCUMENT_MAX_BYTES + 1,
      })
    ).toMatchObject({ ok: false, field: 'media_size_bytes' });
  });

  it('keeps legacy URL-only media unchanged', () => {
    expect(
      resolveMediaSendPlan({
        media_type: 'video',
        media_url: 'https://example.com/clip.mp4',
      })
    ).toMatchObject({ ok: true, kind: 'video', downgradedToDocument: false });
  });

  it('rejects unsupported video MIME types and invalid sizes', () => {
    expect(
      resolveMediaSendPlan({
        media_type: 'video',
        media_url: 'https://example.com/clip.mov',
        media_size_bytes: 10,
        media_mime_type: 'video/quicktime',
      })
    ).toMatchObject({ ok: false, field: 'media_mime_type' });
    expect(
      resolveMediaSendPlan({
        media_type: 'video',
        media_url: 'https://example.com/clip.mp4',
        media_size_bytes: -1,
      })
    ).toMatchObject({ ok: false, field: 'media_size_bytes' });
  });

  it('derives a document filename from the URL when needed', () => {
    expect(
      resolveMediaSendPlan({
        media_type: 'video',
        media_url: 'https://example.com/storage/123-my%20clip',
        media_size_bytes: 50_000_000,
        media_mime_type: 'video/mp4',
      })
    ).toMatchObject({
      ok: true,
      kind: 'document',
      filename: '123-my clip.mp4',
    });
  });
});
