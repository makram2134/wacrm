import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import {
  getTtsStatus,
  resolveTtsSynthesis,
  validateTtsText,
} from '@/lib/experience/tts';

/**
 * GET /api/experience/tts — TTS provider status for this account.
 * A missing table (migration not applied) reads as "not
 * configured", never a 500.
 *
 * POST /api/experience/tts — synthesise a typed reply to a voice
 * note. Body: { text, conversation_id? }.
 *
 * HONEST LIMIT: no TTS provider is configured in this
 * environment, so this always answers 503 `tts_not_configured`
 * (or `tts_provider_not_supported` when a provider name is saved
 * but unwired). It NEVER returns fake audio and never sends a
 * silent/placeholder voice note. When a provider is wired into
 * src/lib/experience/tts.ts, a success returns
 * { audio_url, storage_path } and the composer sends it via the
 * existing voice:true media send.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const { data, error } = await supabase
      .from('voice_settings')
      .select('tts_enabled, tts_provider, voice_clone_status, clone_sample_url')
      .eq('account_id', accountId)
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(getTtsStatus(null));
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json(getTtsStatus(data ?? null));
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'body must be a JSON object' },
        { status: 400 },
      );
    }

    const validated = validateTtsText(body.text);
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 });
    }

    const { data, error } = await supabase
      .from('voice_settings')
      .select('tts_enabled, tts_provider, voice_clone_status, clone_sample_url')
      .eq('account_id', accountId)
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          {
            error:
              'Text-to-speech is not configured — no TTS provider is set up for this account.',
            code: 'tts_not_configured',
          },
          { status: 503 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const result = await resolveTtsSynthesis(data ?? null, validated.text);
    if (!result.ok) {
      return NextResponse.json(
        { error: result.message, code: result.code },
        { status: 503 },
      );
    }

    return NextResponse.json({
      audio_url: result.audioUrl,
      storage_path: result.storagePath,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
