import { describe, expect, it } from 'vitest';
import {
  findServiceProof,
  isProofRequest,
  matchProofService,
  proofInstructionForSystemPrompt,
} from './proof-sending';
import { FALLBACK_PRICES, type StorePriceEntry } from '@/lib/store-prices';

describe('isProofRequest', () => {
  it.each([
    'TikTok likes ka proof dikhao',
    'proof bhejo please',
    'show me proof of youtube subscribers',
    'review dikhao',
    'screenshot bhej dein tiktok followers ka',
    'proof chahiye',
  ])('detects a proof request: %s', (text) => {
    expect(isProofRequest(text)).toBe(true);
  });

  it.each([
    'TikTok 1000 likes chahiye',
    'price kya hai',
    'hello',
    'proof',
  ])('does not fire on a bare mention or a non-proof message: %s', (text) => {
    // A bare "proof" with no verb is not actionable — the AI would
    // otherwise send media at the word alone.
    expect(isProofRequest(text)).toBe(false);
  });

  it('never treats a payment confirmation as a proof request', () => {
    // The payment guard: these MUST keep flowing to the payment
    // flow, never to proof sending.
    expect(isProofRequest('payment kar di hai, screenshot bhej di')).toBe(
      false,
    );
    expect(isProofRequest('paisa bhej diya, screenshot dekh lein')).toBe(
      false,
    );
    expect(isProofRequest('amount send kar di, screenshot attached hai')).toBe(
      false,
    );
    expect(isProofRequest('payment done, screenshot bhej diya hai')).toBe(
      false,
    );
  });
});

describe('matchProofService', () => {
  it('matches the service the customer names', () => {
    const entry = matchProofService(
      'TikTok 1000 likes ka proof dikhao',
      FALLBACK_PRICES,
    );
    expect(entry?.name).toBe('TikTok 1000 Likes');
  });

  it('returns null when no service is named', () => {
    expect(matchProofService('proof dikhao', FALLBACK_PRICES)).toBe(null);
  });
});

function fakeDb(opts: {
  registry?: unknown[] | null;
  registryError?: { code?: string; message?: string } | null;
  automations?: unknown[] | null;
  steps?: unknown[] | null;
}) {
  return {
    from: (table: string) => ({
      select: () => ({
        // service_proofs chains two .eq() calls; automations one.
        eq: () => {
          if (table === 'service_proofs') {
            const res = opts.registryError
              ? { data: null, error: opts.registryError }
              : { data: opts.registry ?? [], error: null };
            return { eq: () => Promise.resolve(res) };
          }
          if (table === 'automations') {
            return Promise.resolve({
              data: opts.automations ?? [],
              error: null,
            });
          }
          return Promise.resolve({ data: [], error: null });
        },
        in: () => ({
          order: () =>
            Promise.resolve({ data: opts.steps ?? [], error: null }),
        }),
      }),
    }),
  };
}

const tiktokLikes: StorePriceEntry = {
  category: 'TikTok',
  name: 'TikTok 1000 Likes',
  prices: [150],
};

describe('findServiceProof', () => {
  it('prefers an exact registry row for the service', async () => {
    const db = fakeDb({
      registry: [
        {
          service_name: 'TikTok 1000 Likes',
          media_url: 'https://example.test/proof.jpg',
          media_kind: 'image',
          is_active: true,
        },
      ],
    });
    const proof = await findServiceProof(db, 'acc-1', tiktokLikes);
    expect(proof).toEqual({
      mediaUrl: 'https://example.test/proof.jpg',
      kind: 'image',
      source: 'registry',
      label: 'TikTok 1000 Likes',
    });
  });

  it('falls back to an automation poster header image', async () => {
    const db = fakeDb({
      registry: [],
      automations: [
        { id: 'a1', name: 'AH Vision – List: TikTok', is_active: true },
      ],
      steps: [
        {
          automation_id: 'a1',
          step_type: 'send_buttons',
          step_config: {
            header_image_url: 'https://example.test/tiktok-poster.jpg',
          },
        },
      ],
    });
    const proof = await findServiceProof(db, 'acc-1', tiktokLikes);
    expect(proof?.source).toBe('automation');
    expect(proof?.mediaUrl).toBe('https://example.test/tiktok-poster.jpg');
    expect(proof?.kind).toBe('image');
  });

  it('prefers a send_media step over a header image', async () => {
    const db = fakeDb({
      registry: [],
      automations: [
        { id: 'a1', name: 'AH Vision – TikTok Keywords', is_active: false },
      ],
      steps: [
        {
          automation_id: 'a1',
          step_type: 'send_media',
          step_config: {
            media_url: 'https://example.test/proof.mp4',
            media_type: 'video',
          },
        },
        {
          automation_id: 'a1',
          step_type: 'send_buttons',
          step_config: {
            header_image_url: 'https://example.test/poster.jpg',
          },
        },
      ],
    });
    const proof = await findServiceProof(db, 'acc-1', tiktokLikes);
    expect(proof?.mediaUrl).toBe('https://example.test/proof.mp4');
    expect(proof?.kind).toBe('video');
  });

  it('returns null when the registry table is missing and no automation has media', async () => {
    const db = fakeDb({
      registryError: {
        code: '42P01',
        message: 'relation "service_proofs" does not exist',
      },
      automations: [],
      steps: [],
    });
    await expect(findServiceProof(db, 'acc-1', tiktokLikes)).resolves.toBe(
      null,
    );
  });

  it('returns null when nothing matches the service', async () => {
    const db = fakeDb({
      registry: [],
      automations: [
        { id: 'a1', name: 'AH Vision – List: YouTube', is_active: true },
      ],
      steps: [
        {
          automation_id: 'a1',
          step_type: 'send_buttons',
          step_config: {
            header_image_url: 'https://example.test/yt-poster.jpg',
          },
        },
      ],
    });
    await expect(findServiceProof(db, 'acc-1', tiktokLikes)).resolves.toBe(
      null,
    );
  });
});

describe('proofInstructionForSystemPrompt', () => {
  it('tells the model a proof is being sent when one exists', () => {
    const text = proofInstructionForSystemPrompt({
      service: tiktokLikes,
      proof: {
        mediaUrl: 'https://example.test/p.jpg',
        kind: 'image',
        source: 'registry',
        label: 'TikTok 1000 Likes',
      },
    });
    expect(text).toContain('being sent as a separate message');
    expect(text).not.toContain('no proof');
  });

  it('tells the model to be honest when no proof exists', () => {
    const text = proofInstructionForSystemPrompt({
      service: tiktokLikes,
      proof: null,
    });
    expect(text).toContain('no proof image or video is on file');
    expect(text).toContain('do not invent a proof');
  });
});
