import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  bucket: null as null | {
    public: boolean;
    file_size_limit: number;
    allowed_mime_types: string[];
  },
  created: [] as unknown[],
  signedPaths: [] as string[],
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'agent',
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 403,
  }),
}));

vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({
    storage: {
      getBucket: async () => ({
        data: h.bucket,
        error: h.bucket ? null : { message: 'not found' },
      }),
      createBucket: async (_id: string, options: unknown) => {
        h.created.push(options);
        h.bucket = {
          public: true,
          file_size_limit: 52_428_800,
          allowed_mime_types: ['video/mp4', 'video/3gpp'],
        };
        return { data: { name: 'automation-media' }, error: null };
      },
      updateBucket: async () => ({ data: { message: 'ok' }, error: null }),
      from: () => ({
        createSignedUploadUrl: async (path: string) => {
          h.signedPaths.push(path);
          return {
            data: {
              signedUrl: `https://storage.test/upload/${path}?token=test`,
              path,
              token: 'test',
            },
            error: null,
          };
        },
        getPublicUrl: (path: string) => ({
          data: {
            publicUrl: `https://storage.test/public/automation-media/${path}`,
          },
        }),
      }),
    },
  }),
}));

import { POST } from './route';

function request(body: unknown) {
  return new Request('https://example.test/api/automations/media/upload-url', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  h.bucket = null;
  h.created = [];
  h.signedPaths = [];
});

describe('POST /api/automations/media/upload-url', () => {
  it('creates the dedicated bucket and signs an account-scoped 50 MiB video upload as document delivery', async () => {
    const res = (await POST(
      request({
        filename: 'My Clip.mp4',
        size: 52_428_800,
        mimeType: 'video/mp4',
      })
    )) as unknown as { status: number; body: Record<string, unknown> };

    expect(res.status).toBe(200);
    expect(h.created).toEqual([
      {
        public: true,
        fileSizeLimit: 52_428_800,
        allowedMimeTypes: ['video/mp4', 'video/3gpp'],
      },
    ]);
    expect(h.signedPaths[0]).toMatch(
      /^account-acc-1\/automation-videos\/\d+-My_Clip\.mp4$/
    );
    expect(res.body.deliveryKind).toBe('document');
    expect(res.body.publicUrl).toContain('/automation-media/account-acc-1/');
  });

  it('reports video delivery at 16 MiB and rejects over the 50 MiB storage cap or non-MP4', async () => {
    const small = (await POST(
      request({
        filename: 'clip.mp4',
        size: 16 * 1024 * 1024,
        mimeType: 'video/mp4',
      })
    )) as unknown as { status: number; body: Record<string, unknown> };
    expect(small.body.deliveryKind).toBe('video');

    const huge = (await POST(
      request({
        filename: 'clip.mp4',
        size: 52_428_801,
        mimeType: 'video/mp4',
      })
    )) as unknown as { status: number; body: { error: string } };
    expect(huge.status).toBe(400);
    expect(huge.body.error).toContain('50 MB');

    const mov = (await POST(
      request({ filename: 'clip.mov', size: 10, mimeType: 'video/quicktime' })
    )) as unknown as { status: number; body: { error: string } };
    expect(mov.status).toBe(400);
    expect(mov.body.error).toContain('MP4');
  });
});
