import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import { loadAiConfig } from '@/lib/ai/config';
import { loadKeyPool, geminiPoolKeys } from '@/lib/ai/key-pool';
import {
  getTtsStatus,
  synthesizeVoiceWithFallback,
  validateTtsText,
  TTS_AI_UNAVAILABLE_CODE,
  TTS_AI_UNAVAILABLE_MESSAGE,
  type TtsStorage,
  type VoiceSettingsRow,
} from '@/lib/experience/tts';

/**
 * GET /api/experience/tts — TTS provider status for this account.
 * A missing table (migration not applied) reads as "not
 * configured", never a 500.
 *
 * POST /api/experience/tts — synthesise a typed reply to a voice
 * note with the male Gemini voice (Fenrir by default, override in
 * voice_settings.voice). Body: { text, conversation_id? }.
 *
 * The synthesis uses the SAME Gemini key the AI chat already uses
 * (loaded via loadAiConfig — no new credential), converts the
 * returned PCM to Ogg/Opus in pure JS, and uploads it to the
 * chat-media bucket. A success returns { audio_url, storage_path }
 * and the composer sends it via the existing voice:true media
 * send. Every failure is a 503 with a machine code — it NEVER
 * returns fake audio and never sends a silent/placeholder voice
 * note.
 */

const VOICE_SETTINGS_COLUMNS =
  'tts_enabled, tts_provider, voice_clone_status, clone_sample_url, voice';
const VOICE_SETTINGS_COLUMNS_LEGACY =
  'tts_enabled, tts_provider, voice_clone_status, clone_sample_url';

/** PostgREST "column not in schema cache" — the voice column (migration
 *  079) is not applied yet. */
function isMissingColumnError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; message?: unknown };
  if (err.code === 'PGRST204') return true;
  return (
    typeof err.message === 'string' &&
    err.message.includes("Could not find the 'voice' column")
  );
}

/**
 * Read the account's voice_settings row. Returns null when the table
 * or the row is missing; tolerates the `voice` column not existing
 * yet (migration 079 pending) by re-reading without it — the code
 * default voice (Fenrir) applies until then.
 */
async function loadVoiceSettings(
  supabase: SupabaseClient,
  accountId: string,
): Promise<VoiceSettingsRow | null> {
  const { data, error } = await supabase
    .from('voice_settings')
    .select(VOICE_SETTINGS_COLUMNS)
    .eq('account_id', accountId)
    .maybeSingle();

  if (!error) return (data ?? null) as VoiceSettingsRow | null;
  if (isMissingTableError(error)) return null;
  if (isMissingColumnError(error)) {
    const legacy = await supabase
      .from('voice_settings')
      .select(VOICE_SETTINGS_COLUMNS_LEGACY)
      .eq('account_id', accountId)
      .maybeSingle();
    if (legacy.error) {
      if (isMissingTableError(legacy.error)) return null;
      throw legacy.error;
    }
    return (legacy.data ?? null) as VoiceSettingsRow | null;
  }
  throw error;
}

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const settings = await loadVoiceSettings(supabase, accountId);
    return NextResponse.json(getTtsStatus(settings));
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

    const settings = await loadVoiceSettings(supabase, accountId);
    if (settings === null) {
      // No voice_settings row at all (migration 077 not applied, or
      // the account never saved one): same honest answer as before.
      const status = getTtsStatus(null);
      return NextResponse.json(
        { error: status.message, code: status.code },
        { status: 503 },
      );
    }

    // TTS rides on the account's Gemini key only — the assistant's
    // on/off switch governs replies, not the agent's own voice-note
    // sending, so the key is loaded without requiring it active.
    // A decrypt failure reads as "unavailable", never a 500 and
    // never any key material in the response.
    //
    // Key-pool fallback (Feature 2, batch 8): the primary key is
    // tried first, then the account's Gemini pool keys in rotation
    // order — a 429/quota failure on one key falls through to the
    // next via `synthesizeVoiceWithFallback`. A pool Gemini key can
    // also serve TTS when no primary key is configured at all.
    let aiConfig: { apiKey: string; baseUrl?: string | null } | null = null;
    try {
      const loaded = await loadAiConfig(supabase, accountId, {
        requireActive: false,
      });
      aiConfig = loaded
        ? { apiKey: loaded.apiKey, baseUrl: loaded.baseUrl }
        : null;
    } catch {
      aiConfig = null;
    }
    const poolKeys = await loadKeyPool(supabase, accountId);
    const candidates: { apiKey: string; baseUrl?: string | null }[] = [
      ...(aiConfig ? [aiConfig] : []),
      ...geminiPoolKeys(poolKeys).map((key) => ({
        apiKey: key.apiKey,
        baseUrl: key.baseUrl,
      })),
    ];
    if (candidates.length === 0) {
      return NextResponse.json(
        { error: TTS_AI_UNAVAILABLE_MESSAGE, code: TTS_AI_UNAVAILABLE_CODE },
        { status: 503 },
      );
    }

    const storage: TtsStorage = {
      async uploadOgg(path, ogg) {
        const { error } = await supabase.storage
          .from('chat-media')
          .upload(path, ogg, { contentType: 'audio/ogg', upsert: false });
        return { error: error ? new Error(error.message) : null };
      },
      publicUrl(path) {
        return supabase.storage.from('chat-media').getPublicUrl(path).data
          .publicUrl;
      },
    };

    const result = await synthesizeVoiceWithFallback({
      settings,
      text: validated.text,
      candidates,
      storage,
      accountId,
    });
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
