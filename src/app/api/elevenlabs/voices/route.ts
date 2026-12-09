import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { isMissingTableError } from '@/lib/sales/db';
import { getT } from '@/lib/i18n/translate';
import { ELEVENLABS_NOT_CONFIGURED_CODE } from '@/lib/elevenlabs/tts';
import {
  deleteElevenLabsVoice,
  isElevenLabsEngine,
  listElevenLabsVoices,
  setElevenLabsVoice,
  validateVoiceId,
} from '@/lib/elevenlabs/voices';
import {
  elevenLabsErrorResponse,
  loadElevenLabsClient,
} from '../helpers';

const t = getT('Api');

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

/**
 * GET /api/elevenlabs/voices — (agent+) list the account's voice
 * registry rows. POST — (admin+) save one row (upsert by
 * account/gender/voice_id). DELETE?id= — (admin+) remove one row.
 *
 * Voice IDs travel byte-for-byte (see src/lib/elevenlabs/voices.ts);
 * the response echoes the stored row, never a provider secret.
 * A missing table (migration 085 not applied yet) reads as an empty
 * registry on GET and is a 503 on POST/DELETE.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    // ?type=my_all: the account's own upstream voices (clones) via
    // client.listMyVoices — the default (no type) is the registry
    // below, which is what Settings renders. Added additively:
    // the registry path is unchanged.
    if (
      new URL(request.url).searchParams.get('type') === 'my_all'
    ) {
      const ctx = await loadElevenLabsClient(supabase, accountId);
      if (!ctx) {
        return NextResponse.json(
          {
            error:
              'ElevenLabs is not configured — no API key is saved for this account.',
            code: ELEVENLABS_NOT_CONFIGURED_CODE,
          },
          { status: 503 },
        );
      }
      let result;
      try {
        result = await ctx.client.listMyVoices();
      } catch (err) {
        return elevenLabsErrorResponse(err);
      }
      return NextResponse.json({
        voices: result.voices.map((v) => ({
          voice_id: v.voiceId,
          name: v.name,
          engine: v.engine ?? null,
          preview: v.preview ?? null,
          tags: v.tags ?? [],
        })),
      });
    }
    const voices = await listElevenLabsVoices(supabase, accountId);
    return NextResponse.json({ voices });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');

    const limit = checkRateLimit(
      `elevenlabs-voices:${userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return bad(t('common.invalidRequestBody'));
    }

    const gender = body.gender as unknown;
    if (gender !== 'male' && gender !== 'female') {
      return bad(t('elevenlabs.invalidGender'));
    }
    const checked = validateVoiceId(body.voice_id);
    if (!checked.ok) return bad(t('elevenlabs.invalidVoiceId'));
    if (!isElevenLabsEngine(body.engine)) {
      return bad(t('elevenlabs.invalidEngine'));
    }
    const label = typeof body.label === 'string' ? body.label : null;

    try {
      const voice = await setElevenLabsVoice(supabase, accountId, {
        gender,
        voiceId: checked.voiceId,
        engine: body.engine,
        label,
        makeDefault: body.make_default === true,
      });
      return NextResponse.json({ voice }, { status: 201 });
    } catch (err) {
      if (isMissingTableError(err)) {
        return NextResponse.json(
          { error: t('elevenlabs.voicesTableMissing') },
          { status: 503 }
        );
      }
      console.error('[elevenlabs/voices POST] save error:', err);
      return NextResponse.json(
        { error: t('elevenlabs.saveFailed') },
        { status: 500 }
      );
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const id = new URL(request.url).searchParams.get('id');
    if (!id) return bad(t('elevenlabs.idRequired'));

    try {
      await deleteElevenLabsVoice(supabase, accountId, id);
      return NextResponse.json({ success: true });
    } catch (err) {
      if (isMissingTableError(err)) {
        return NextResponse.json(
          { error: t('elevenlabs.voicesTableMissing') },
          { status: 503 }
        );
      }
      console.error('[elevenlabs/voices DELETE] error:', err);
      return NextResponse.json(
        { error: t('elevenlabs.deleteFailed') },
        { status: 500 }
      );
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}
