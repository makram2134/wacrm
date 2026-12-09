import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import { loadAiConfig } from '@/lib/ai/config';
import { loadKeyPool, geminiPoolKeys } from '@/lib/ai/key-pool';
import {
  decideVoiceReply,
  loadChatVoiceSettings,
  resolveElevenLabsGenderForMode,
} from '@/lib/ai/voice-mode';
import { isOwnerSendBlockedByAi } from '@/lib/ai/owner-send-guard';
import { createElevenLabsClient } from '@/lib/elevenlabs/client';
import { loadElevenLabsConfig } from '@/lib/elevenlabs/config';
import { synthesizeElevenLabsVoice } from '@/lib/elevenlabs/tts';
import {
  listElevenLabsVoices,
  resolveRegistryVoiceId,
  type ElevenLabsVoiceRow,
} from '@/lib/elevenlabs/voices';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import {
  sendMessageToConversation,
  SendMessageError,
} from '@/lib/whatsapp/send-message';
import {
  getTtsStatus,
  resolveElevenLabsEngine,
  resolveTtsProvider,
  resolveTtsVoice,
  synthesizeVoiceWithFallback,
  validateTtsText,
  GEMINI_TTS_MODEL,
  GEMINI_TTS_MODEL_FAST,
  TTS_AI_UNAVAILABLE_CODE,
  TTS_AI_UNAVAILABLE_MESSAGE,
  TTS_PROVIDER_ERROR_CODE,
  type TtsStorage,
  type TtsSynthesisResult,
  type VoiceSettingsRow,
} from '@/lib/experience/tts';

/**
 * The TTS round trip can legitimately take ~30 s when Gemini is slow
 * (measured 18–23 s on the old model), so this route opts out of the
 * platform default execution limit — a function killed mid-synthesis
 * would surface as a failed send, not a slow one.
 */
export const maxDuration = 60;

/**
 * GET /api/experience/tts — TTS provider status for this account.
 * A missing table (migration not applied) reads as "not
 * configured", never a 500. The response also carries an
 * `elevenlabs` block (configured / per-gender registry voices /
 * effective provider) — additive, the existing status shape is
 * unchanged.
 *
 * POST /api/experience/tts — synthesise a typed reply to a voice
 * note with the Gemini voice the chat has selected (per-chat voice
 * mode: female → Aoede, male → Fenrir; otherwise the saved
 * `voice_settings.voice`, else Fenrir). Body: { text,
 * conversation_id?, send?, reply_to_message_id? }.
 *
 * ElevenLabs is the PRIMARY provider when it is configured
 * (`resolveTtsProvider`): the per-chat voice maps to a registry
 * gender, the registry voice_id synthesises via
 * `synthesizeElevenLabsVoice`, and the response carries
 * `provider: 'elevenlabs'` + the voice_id actually used. Without
 * a key or a registry voice for the gender, the Gemini path below
 * runs exactly as before (`provider: 'gemini'`).
 *
 * Speed (measured 2026-12-09, exact owner test text, Aoede):
 * synthesis uses `gemini-3.1-flash-tts-preview` (~4–5 s) instead of
 * `gemini-2.5-flash-preview-tts` (18–23 s, timing out in 3 of 7
 * calls), with a one-time fallback to the 2.5 model if the fast one
 * ever 404s. The key pool is loaded only when the primary key fails
 * with a provider error, and a synthesis timeout never cascades
 * through the pool (the model is slow, not the key). The settings
 * + key + per-chat voice loads run in parallel, not serially.
 *
 * With `send: true` (the owner composer's Send-as-voice button) the
 * route ALSO sends the voice note in the same request via the shared
 * send core — one round trip instead of two (no second auth, no
 * second conversation/guard load) — and returns `message_id` /
 * `whatsapp_message_id` so the composer confirms the optimistic
 * bubble instead of posting to /api/whatsapp/send again. The
 * owner-send guard (AI ON → 409) and the send rate limit are
 * enforced BEFORE synthesis, so a locked chat fails fast instead of
 * burning a TTS call. On a send failure the uploaded audio object
 * is deleted again, so nothing orphans in the bucket.
 *
 * The synthesis uses the SAME Gemini key the AI chat already uses
 * (loaded via loadAiConfig — no new credential), converts the
 * returned PCM to Ogg/Opus in pure JS, and uploads it to the
 * chat-media bucket. A success returns { audio_url, storage_path,
 * voice } and the composer sends it via the existing voice:true media
 * send (or the combined send above). Every failure is a 503 with a
 * machine code — it NEVER returns fake audio and never sends a
 * silent/placeholder voice note.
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

/**
 * The voice the OWNER's manual Send-as-voice uses for this chat.
 * This is the voice the thread header has selected — the per-chat
 * voice mode (female → Aoede, male → Fenrir, random → the locked
 * voice when one exists, else a fresh pick; voice_only/automatic →
 * the saved account voice). The locked resolved voice (migration
 * 084, set by the auto-reply path) wins when present, so the owner
 * and the AI speak with the same voice in one conversation.
 *
 * Read-only: unlike the auto-reply resolver it never writes a lock
 * — an owner's manual voice note must not re-voice the AI's future
 * replies. Returns null when the mode names no voice (text_only,
 * or automatic answering text) — the caller then falls back to the
 * saved `voice_settings.voice` via `resolveTtsVoice`.
 *
 * Before this fix the composer path ignored the per-chat mode
 * entirely: with the mode on female and `voice_settings.voice`
 * still Fenrir, Send-as-voice synthesised a MALE voice note.
 */
async function resolveOwnerVoiceOverride(
  supabase: SupabaseClient,
  conversationId: string,
  settings: VoiceSettingsRow | null,
): Promise<string | null> {
  const { mode, lockedVoice } = await loadChatVoiceSettings(
    supabase,
    conversationId
  );
  if (lockedVoice) return lockedVoice;
  const decision = decideVoiceReply({
    mode,
    inboundIsVoice: false,
    defaultVoice: settings?.voice ?? null,
  });
  return decision.voiceName;
}

/** True when a synthesis failure is "this model does not exist"
 *  (HTTP 404 from Gemini) — the only failure worth retrying with
 *  the fallback model. */
function isModelNotFound(result: { code: string; message: string }): boolean {
  return (
    result.code === TTS_PROVIDER_ERROR_CODE &&
    result.message.includes('HTTP 404')
  );
}

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const [settings, elevenLabs] = await Promise.all([
      loadVoiceSettings(supabase, accountId),
      // Lazy registry: the voice list is only read when a key is
      // configured; a failed load reads as "not configured", never
      // a 500 — the Gemini status below is unaffected.
      loadElevenLabsConfig(supabase, accountId)
        .then(async (config) => ({
          config,
          voices: config
            ? await listElevenLabsVoices(supabase, accountId).catch(
                () => [] as ElevenLabsVoiceRow[],
              )
            : ([] as ElevenLabsVoiceRow[]),
        }))
        .catch(() => ({
          config: null,
          voices: [] as ElevenLabsVoiceRow[],
        })),
    ]);
    const gender = resolveElevenLabsGenderForMode({
      voiceName: settings?.voice ?? null,
    });
    const elevenLabsVoiceId = resolveRegistryVoiceId(
      elevenLabs.voices,
      gender,
    );
    return NextResponse.json({
      ...getTtsStatus(settings),
      elevenlabs: {
        configured: elevenLabs.config !== null,
        maleVoiceSet:
          resolveRegistryVoiceId(elevenLabs.voices, 'male') !== null,
        femaleVoiceSet:
          resolveRegistryVoiceId(elevenLabs.voices, 'female') !== null,
        provider: resolveTtsProvider({
          elevenLabsConfig: elevenLabs.config,
          elevenLabsVoiceId,
          settings,
        }),
      },
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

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

    const conversationId =
      typeof body.conversation_id === 'string' && body.conversation_id.trim()
        ? body.conversation_id.trim()
        : null;
    // Combined send (owner composer's Send-as-voice): synthesise AND
    // send in this one request. Needs a conversation to send into.
    const sendRequested = body.send === true;
    if (sendRequested && !conversationId) {
      return NextResponse.json(
        { error: 'conversation_id is required to send as a voice note' },
        { status: 400 },
      );
    }
    const replyToMessageId =
      typeof body.reply_to_message_id === 'string' &&
      body.reply_to_message_id.trim()
        ? body.reply_to_message_id.trim()
        : undefined;

    // The independent loads run together instead of serially — each
    // is ~0.6 s from the serverless runtime, so the old serial
    // settings → key → pool chain cost ~1.9 s before synthesis even
    // started. The key pool is NOT in this batch: it is only needed
    // when the primary key fails with a provider error, so it loads
    // lazily below. The lockout row rides along only for a combined
    // send; the per-chat voice resolve runs after this batch because
    // it needs the settings row for its default-voice fallback.
    // ElevenLabs (primary provider when configured): the key +
    // registry voices load in parallel with the batch below — the
    // registry is only read when a key exists, and a failed load
    // reads as "not configured" (Gemini path), never a 500. The
    // promise is awaited only after the guard / rate-limit checks,
    // so a locked or rate-limited chat fails fast without waiting
    // on it.
    const elevenLabsPromise = loadElevenLabsConfig(supabase, accountId)
      .then(async (config) => ({
        config,
        voices: config
          ? await listElevenLabsVoices(supabase, accountId).catch(
              () => [] as ElevenLabsVoiceRow[],
            )
          : ([] as ElevenLabsVoiceRow[]),
      }))
      .catch(() => ({
        config: null,
        voices: [] as ElevenLabsVoiceRow[],
      }));

    const [settings, aiConfig, lockoutConversation] = await Promise.all([
      loadVoiceSettings(supabase, accountId),
      (async (): Promise<{
        apiKey: string;
        baseUrl?: string | null;
      } | null> => {
        // TTS rides on the account's Gemini key only — the
        // assistant's on/off switch governs replies, not the agent's
        // own voice-note sending, so the key is loaded without
        // requiring it active. A decrypt failure reads as
        // "unavailable", never a 500 and never any key material in
        // the response.
        try {
          const loaded = await loadAiConfig(supabase, accountId, {
            requireActive: false,
          });
          return loaded
            ? { apiKey: loaded.apiKey, baseUrl: loaded.baseUrl }
            : null;
        } catch {
          return null;
        }
      })(),
      sendRequested && conversationId
        ? (async () => {
            const { data } = await supabase
              .from('conversations')
              .select(
                'id, ai_autoreply_disabled, ai_autoreply_override, assigned_agent_id, contact_id',
              )
              .eq('id', conversationId)
              .eq('account_id', accountId)
              .maybeSingle();
            return data ?? null;
          })()
        : Promise.resolve(null),
    ]);

    if (settings === null) {
      // No voice_settings row at all (migration 077 not applied, or
      // the account never saved one): same honest answer as before.
      const status = getTtsStatus(null);
      return NextResponse.json(
        { error: status.message, code: status.code },
        { status: 503 },
      );
    }

    // Per-chat voice (female → Aoede, male → Fenrir, …) + owner
    // lockout guard, in parallel: neither depends on the other, and
    // both must settle before synthesis starts.
    const [voiceOverride, guardBlocked] = await Promise.all([
      conversationId
        ? resolveOwnerVoiceOverride(supabase, conversationId, settings)
        : Promise.resolve(null),
      sendRequested
        ? (async (): Promise<boolean> => {
            if (!lockoutConversation) return false;
            // Owner lockout while AI is ON (Part 3): same guard the
            // send route enforces — checked BEFORE synthesis so a
            // locked chat fails fast with 409 instead of burning a
            // TTS call and then refusing the send. The guard fails
            // open on a DB lookup error (logged inside), so a
            // database blip never blocks the owner from replying.
            return isOwnerSendBlockedByAi({
              db: supabase,
              accountId,
              conversation: lockoutConversation,
            });
          })()
        : Promise.resolve(false),
    ]);

    if (sendRequested) {
      if (!lockoutConversation) {
        return NextResponse.json(
          { error: 'Conversation not found' },
          { status: 404 },
        );
      }
      if (guardBlocked) {
        return NextResponse.json(
          {
            error:
              'The AI assistant is handling this chat — turn it off to send as the owner.',
          },
          { status: 409 },
        );
      }
      // Same per-user send budget as /api/whatsapp/send, enforced
      // before synthesis so a rate-limited send fails fast.
      const limit = checkRateLimit(`send:${userId}`, RATE_LIMITS.send);
      if (!limit.success) {
        return rateLimitResponse(limit);
      }
    }

    const voice = resolveTtsVoice(settings, voiceOverride);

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

    // Provider selection (shared rule): ElevenLabs is primary
    // only when the toggle is on AND a key is configured AND a
    // registry voice exists for this chat's gender (per-chat voice
    // → gender: Aoede → female, Fenrir → male). Otherwise the
    // Gemini path below runs exactly as before.
    const elevenLabs = await elevenLabsPromise;
    const gender = resolveElevenLabsGenderForMode({ voiceName: voice });
    const elevenLabsVoiceId = resolveRegistryVoiceId(
      elevenLabs.voices,
      gender,
    );
    const provider = resolveTtsProvider({
      elevenLabsConfig: elevenLabs.config,
      elevenLabsVoiceId,
      settings,
    });

    let result: TtsSynthesisResult;
    let voiceUsed = voice;
    if (
      provider === 'elevenlabs' &&
      elevenLabs.config &&
      elevenLabsVoiceId
    ) {
      // ElevenLabs synthesis (same { text, storage, accountId }
      // deps as the Gemini path; the registry row's engine, else
      // 'el'). A failure here is reported as a 503 — it does NOT
      // fall back to Gemini: the key/voice is configured, so a
      // Gemini retry would hide a real ElevenLabs problem.
      const client = createElevenLabsClient(elevenLabs.config);
      result = await synthesizeElevenLabsVoice({
        config: elevenLabs.config,
        text: validated.text,
        voiceId: elevenLabsVoiceId,
        engine: resolveElevenLabsEngine(
          elevenLabs.voices,
          elevenLabsVoiceId,
        ),
        storage,
        accountId,
        client,
      });
      voiceUsed = elevenLabsVoiceId;
    } else {
      // Key-pool fallback (Feature 2, batch 8): the primary key is
      // tried first, then the account's Gemini pool keys — but only
      // when the primary fails with a provider error (429/quota/auth/
      // 5xx). A pool Gemini key can also serve TTS when no primary key
      // is configured at all. A timeout never reaches the pool: the
      // model was slow, not the key, so another key would wait just
      // as long — the lib returns `tts_provider_timeout` and the loop
      // stops (see `synthesizeVoiceWithFallback`).
      const synthesize = (
        model: string,
        candidates: { apiKey: string; baseUrl?: string | null }[]
      ) =>
        synthesizeVoiceWithFallback({
          settings,
          text: validated.text,
          candidates,
          storage,
          accountId,
          voiceOverride,
          model,
        });

      let candidates: { apiKey: string; baseUrl?: string | null }[] =
        aiConfig ? [aiConfig] : [];
      if (candidates.length === 0) {
        const poolKeys = await loadKeyPool(supabase, accountId);
        candidates = geminiPoolKeys(poolKeys).map((key) => ({
          apiKey: key.apiKey,
          baseUrl: key.baseUrl,
        }));
      }
      if (candidates.length === 0) {
        return NextResponse.json(
          {
            error: TTS_AI_UNAVAILABLE_MESSAGE,
            code: TTS_AI_UNAVAILABLE_CODE,
          },
          { status: 503 },
        );
      }

      // Fast model first, one-time fallback to the 2.5 model if the
      // fast one ever 404s (retired / not enabled for this key).
      let model = GEMINI_TTS_MODEL_FAST;
      result = await synthesize(model, candidates);
      if (!result.ok && isModelNotFound(result)) {
        model = GEMINI_TTS_MODEL;
        result = await synthesize(model, candidates);
      }
      // Provider error on every tried key (e.g. 429 on the primary):
      // only now load the pool and try its Gemini keys, same model.
      if (
        !result.ok &&
        result.code === TTS_PROVIDER_ERROR_CODE &&
        aiConfig
      ) {
        const poolKeys = await loadKeyPool(supabase, accountId);
        const poolCandidates = geminiPoolKeys(poolKeys).map((key) => ({
          apiKey: key.apiKey,
          baseUrl: key.baseUrl,
        }));
        if (poolCandidates.length > 0) {
          result = await synthesize(model, poolCandidates);
        }
      }
    }
    if (!result.ok) {
      return NextResponse.json(
        { error: result.message, code: result.code },
        { status: 503 },
      );
    }

    // Combined send: deliver the voice note through the shared send
    // core (Meta send → persist → pause flows) in this same request,
    // so the composer needs no second round trip. On a send failure
    // the uploaded audio is deleted again — it was never referenced
    // by a message row.
    if (sendRequested && conversationId) {
      try {
        const sent = await sendMessageToConversation(supabase, accountId, {
          conversationId,
          messageType: 'audio',
          mediaUrl: result.audioUrl,
          replyToMessageId,
          senderId: userId,
        });
        return NextResponse.json({
          audio_url: result.audioUrl,
          storage_path: result.storagePath,
          voice: voiceUsed,
          provider,
          message_id: sent.messageId,
          whatsapp_message_id: sent.whatsappMessageId,
        });
      } catch (err) {
        await supabase.storage
          .from('chat-media')
          .remove([result.storagePath])
          .catch(() => {});
        if (err instanceof SendMessageError) {
          return NextResponse.json(
            { error: err.message },
            { status: err.status },
          );
        }
        throw err;
      }
    }

    return NextResponse.json({
      audio_url: result.audioUrl,
      storage_path: result.storagePath,
      voice: voiceUsed,
      provider,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
