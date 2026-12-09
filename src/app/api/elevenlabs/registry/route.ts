import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import {
  isElevenLabsEngine,
  listElevenLabsVoices,
  setElevenLabsVoice,
  validateVoiceId,
} from '@/lib/elevenlabs/voices';

/**
 * GET /api/elevenlabs/registry — list the account's registry
 * voices (male/female voice_id + engine, byte-for-byte).
 *
 * POST /api/elevenlabs/registry — save one registry voice. Body
 * (camelCase): { gender, voiceId, engine, label?, makeDefault? }.
 * Both endpoints are owner-only; the settings UI uses the
 * /api/elevenlabs/voices endpoints for the same rows (snake_case).
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('owner');

    const voices = await listElevenLabsVoices(supabase, accountId);
    return NextResponse.json({ voices });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('owner');

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'body must be a JSON object' },
        { status: 400 }
      );
    }
    const gender = body.gender;
    if (gender !== 'male' && gender !== 'female') {
      return NextResponse.json(
        { error: "gender must be 'male' or 'female'" },
        { status: 400 }
      );
    }
    const checked = validateVoiceId(body.voiceId ?? body.voice_id);
    if (!checked.ok) {
      return NextResponse.json({ error: checked.error }, { status: 400 });
    }
    if (!isElevenLabsEngine(body.engine)) {
      return NextResponse.json(
        { error: 'engine must be one of el, elpro, hailuo, cartesia' },
        { status: 400 }
      );
    }
    const label =
      typeof body.label === 'string' && body.label.trim()
        ? body.label.trim()
        : null;
    const makeDefault = body.makeDefault === true || body.make_default === true;

    let row;
    try {
      row = await setElevenLabsVoice(supabase, accountId, {
        gender,
        voiceId: checked.voiceId,
        engine: body.engine,
        label,
        makeDefault,
      });
    } catch (err) {
      if (isMissingTableError(err)) {
        return NextResponse.json(
          {
            error:
              'The ElevenLabs voice registry is not set up yet — apply migration 085 first.',
          },
          { status: 503 }
        );
      }
      if (err instanceof Error) {
        return NextResponse.json({ error: err.message }, { status: 400 });
      }
      throw err;
    }
    return NextResponse.json({ voice: row });
  } catch (error) {
    return toErrorResponse(error);
  }
}
