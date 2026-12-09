import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { ELEVENLABS_NOT_CONFIGURED_CODE } from '@/lib/elevenlabs/tts';
import { elevenLabsErrorResponse, loadElevenLabsClient } from '../helpers';

/**
 * GET /api/elevenlabs/library — the Explore catalog, paginated.
 * Thin wrapper over `client.listLibraryVoices`. Query params: q,
 * lang, gender, age, category, page, per (clamped to ≤ 100).
 *
 * Voices are returned with `voice_id` byte-for-byte — the value
 * exactly as the provider returned it (the client maps the field
 * to camelCase internally; this route maps it back, because the
 * settings voice picker reads `voice_id` / `preview_url`).
 * No key configured → 503, never a 500.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const params = new URL(request.url).searchParams;
    const str = (name: string): string | undefined => {
      const raw = params.get(name);
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      return trimmed || undefined;
    };
    const int = (name: string): number | undefined => {
      const raw = params.get(name);
      if (raw === null) return undefined;
      const n = Number.parseInt(raw, 10);
      return Number.isFinite(n) ? n : undefined;
    };
    const perRaw = int('per');
    const per =
      perRaw === undefined ? undefined : Math.min(100, Math.max(1, perRaw));
    const pageRaw = int('page');
    const page = pageRaw === undefined ? undefined : Math.max(1, pageRaw);

    const ctx = await loadElevenLabsClient(supabase, accountId);
    if (!ctx) {
      return NextResponse.json(
        {
          error:
            'ElevenLabs is not configured — no API key is saved for this account.',
          code: ELEVENLABS_NOT_CONFIGURED_CODE,
        },
        { status: 503 }
      );
    }

    let result;
    try {
      result = await ctx.client.listLibraryVoices({
        q: str('q'),
        lang: str('lang'),
        gender: str('gender'),
        age: str('age'),
        category: str('category'),
        page,
        per,
      });
    } catch (err) {
      return elevenLabsErrorResponse(err);
    }
    return NextResponse.json({
      page: result.page ?? null,
      pages: result.pages ?? null,
      total: result.total ?? null,
      voices: result.voices.map((v) => ({
        voice_id: v.voiceId,
        name: v.name,
        engine: v.engine ?? null,
        preview_url: v.previewUrl ?? null,
        tags: v.tags ?? [],
      })),
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
