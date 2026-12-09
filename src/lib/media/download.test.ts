import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadMediaMessage } from './download';
import { MediaResponseError } from './blob-cache';
import type { Message } from '@/types';

function imageMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    conversation_id: 'conv-1',
    sender_type: 'customer',
    content_type: 'image',
    media_url: 'https://example.test/shot.jpg',
    media_type: 'image/jpeg',
    status: 'delivered',
    created_at: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

/** Minimal document stub: clickAnchor only needs createElement + body. */
function stubDocument() {
  const anchors: Record<string, unknown>[] = [];
  vi.stubGlobal('document', {
    createElement: vi.fn(() => {
      const el: Record<string, unknown> = {
        style: {},
        click: vi.fn(),
        remove: vi.fn(),
      };
      anchors.push(el);
      return el;
    }),
    body: { appendChild: vi.fn() },
  });
  return anchors;
}

describe('downloadMediaMessage', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fake');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns 'downloaded' and saves the blob under a filename", async () => {
    const anchors = stubDocument();
    fetchMock.mockResolvedValueOnce(
      new Response('bytes', {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg' },
      }),
    );

    const result = await downloadMediaMessage(imageMessage());

    expect(result).toBe('downloaded');
    expect(fetchMock).toHaveBeenCalledWith('https://example.test/shot.jpg');
    expect(URL.createObjectURL).toHaveBeenCalled();
    expect(anchors).toHaveLength(1);
    expect(anchors[0].href).toBe('blob:fake');
    expect(anchors[0].download).toBe('shot.jpg');
    expect(anchors[0].target).toBeUndefined();
  });

  it("returns 'opened_in_tab' when the blob fetch fails outright", async () => {
    // A bucket with a stricter CORS policy than ours blocks the XHR
    // while the browser can still navigate to the object: the URL is
    // handed to a new tab, and the caller is told — previously this
    // was a silent void return.
    const anchors = stubDocument();
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));

    const result = await downloadMediaMessage(imageMessage());

    expect(result).toBe('opened_in_tab');
    expect(anchors).toHaveLength(1);
    expect(anchors[0].href).toBe('https://example.test/shot.jpg');
    expect(anchors[0].target).toBe('_blank');
    expect(anchors[0].download).toBeUndefined();
  });

  it('rethrows when there is no document to open a tab in', async () => {
    // Node (and any context without a DOM): openInNewTab returns
    // false, so the original fetch error surfaces to the caller.
    vi.stubGlobal('document', undefined);
    const error = new TypeError('fetch failed');
    fetchMock.mockRejectedValueOnce(error);

    await expect(downloadMediaMessage(imageMessage())).rejects.toBe(error);
  });

  it('throws on a refused response instead of opening a tab onto it', async () => {
    // An expired inbound-media 401 is a real failure — quietly
    // opening a tab onto that error would hide it.
    stubDocument();
    fetchMock.mockResolvedValueOnce(new Response('gone', { status: 401 }));

    await expect(downloadMediaMessage(imageMessage())).rejects.toBeInstanceOf(
      MediaResponseError,
    );
  });

  it('throws when the message has no attachment', async () => {
    stubDocument();
    await expect(
      downloadMediaMessage(imageMessage({ media_url: undefined })),
    ).rejects.toThrow('This message has no attachment.');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
