import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import { loadAiConfig } from '@/lib/ai/config';
import { loadKeyPool, geminiPoolKeys } from '@/lib/ai/key-pool';
import {
  decideVoiceReply,
  isChatVoiceMode,
  loadChatVoiceSettings,
  resolveElevenLabsGenderForMode,
  saveChatVoiceMode,
  type ChatVoiceMode,
} from '@/lib/ai/voice-mode';
import { isOwnerSendBlockedByAi } from '@/lib/ai/owner-send-guard';
import { createElevenLabsClient } from '@/lib/elevenlabs/client';
import { loadElevenLabsConfig } from '@/lib/elevenlabs/config';
import {
  convertElevenLabsMp3ToVoiceNote,
  synthesizeElevenLabsVoiceAsync,
  waitForElevenLabsTts,
} from '@/lib/elevenlabs/tts';
import {
  ELEVENLABS_TTS_DEDUP_WINDOW_MS,
  findElevenLabsTtsJob,
  findRecentProcessingJob,
  hashElevenLabsTtsInput,
  insertElevenLabsTtsJob,
  stringifyCreditsLeft,
  updateElevenLabsTtsJob,
} from '../../elevenlabs/helpers';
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
  GEMINI_FEMALE_VOICES,
  GEMINI_MALE_VOICES,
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
 * conversation_id?, send?, reply_to_message_id?, voice_mode? } —
 * `voice_mode` is the thread header's current selection, carried by
 * the composer so a note sent right after changing the mode uses
 * the NEW mode (and persists it best-effort); absent/invalid →
 * the stored mode, exactly as before.
 *
 * ElevenLabs is the PRIMARY provider when it is configured
 * (`resolveTtsProvider`): the per-chat voice maps to a registry
 * gender, the registry voice_id synthesises via the async
 * `synthesizeElevenLabsVoiceAsync` + in-request poll
 * (`waitForElevenLabsTts`, 40 s budget) — the old sync call
 * aborted at the client's 30 s timeout on cold first generations —
 * and the response carries `provider: 'elevenlabs'` + the voice_id
 * actually used. A job still running at the 40 s deadline answers
 * 202 with its taskId for the composer to poll; without a key or a
 * registry voice for the gender, the Gemini path below runs
 * exactly as before (`provider: 'gemini'`).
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

/**
 * In-request wait budget for an async ElevenLabs generation
 * (Worker A speed audit, 2026-12-09). The sync POST aborts at the
 * client's 30 s timeout, so a cold Explore-voice first generation
 * (>30 s) always failed even though this route allows 60 s. The
 * async submit acks in ~10 ms (mocked) and the job is polled here
 * for up to 40 s — leaving room inside maxDuration 60 for the
 * pre-synthesis loads (~2–3 s), the MP3→Ogg conversion (~0.3–1.5 s
 * for a short note) and the combined Meta send (~1–2 s). A job
 * still running at the deadline is NOT a failure: the route
 * answers 202 with its taskId and the composer polls
 * GET /api/elevenlabs/tts/[taskId] until it lands.
 */
const ELEVENLABS_EXPERIENCE_WAIT_MS = 40_000;

/**
 * Storage object path for a chat-media public URL
 * (`…/storage/v1/object/public/chat-media/<path>`), or null when
 * the URL is not a chat-media URL. Lets a reused completed job
 * (row has only the public URL) answer with the same
 * `storage_path` shape as a fresh conversion — the composer needs
 * it to GC the object if the send fails.
 */
function storagePathFromChatMediaUrl(audioUrl: string | null): string | null {
  if (!audioUrl) return null;
  const marker = '/chat-media/';
  const idx = audioUrl.indexOf(marker);
  return idx >= 0 ? audioUrl.slice(idx + marker.length) : null;
}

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
 *
 * `opts.requestedMode` (Option E, male-voice race fix 2026-12-09)
 * is the mode the thread header currently shows, carried in the
 * POST body by the composer. The header saves the mode
 * asynchronously, so a note sent right after changing it must not
 * be synthesised under the mode the DB still holds: the requested
 * mode wins for THIS send, and it is persisted best-effort via
 * `saveChatVoiceMode` so the DB and the send agree (the save
 * clears a stale lock on mode change, as designed; the persist is
 * skipped when the mode already matches the stored one, and a
 * failed persist never fails the send). When the persist fails, a
 * stored lock naming the opposite gender to an explicit male /
 * female request is still dropped — the same belt-and-braces rule
 * as `resolveVoiceForReply`. With no requested mode the behaviour
 * is exactly as before (the stored lock wins).
 */
async function resolveOwnerVoiceOverride(
  supabase: SupabaseClient,
  conversationId: string,
  settings: VoiceSettingsRow | null,
  opts: { accountId?: string; requestedMode?: ChatVoiceMode | null } = {},
): Promise<string | null> {
  const { mode: storedMode, lockedVoice: storedLock } =
    await loadChatVoiceSettings(supabase, conversationId);
  let mode = storedMode;
  let lockedVoice = storedLock;
  const requestedMode = opts.requestedMode ?? null;
  if (requestedMode && requestedMode !== storedMode) {
    mode = requestedMode;
    if (opts.accountId) {
      const saved = await saveChatVoiceMode(
        supabase,
        opts.accountId,
        conversationId,
        requestedMode,
      ).catch(() => false);
      // The save clears a stale lock on mode change, so a saved
      // mode means the lock is gone; an unsaved one keeps the lock
      // below, where the stale-opposite-gender check still applies.
      if (saved) lockedVoice = null;
    }
    if (lockedVoice) {
      const staleOppositeGender =
        (mode === 'male' &&
          (GEMINI_FEMALE_VOICES as readonly string[]).includes(
            lockedVoice,
          )) ||
        (mode === 'female' &&
          (GEMINI_MALE_VOICES as readonly string[]).includes(lockedVoice));
      if (staleOppositeGender) lockedVoice = null;
    }
  }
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
    // The thread header's current selection, carried by the composer
    // (Option E, male-voice race fix 2026-12-09): the header saves
    // the mode asynchronously, so a voice note sent right after
    // changing it must not be synthesised under the mode the DB
    // still holds. Absent or invalid → exactly today's DB-read
    // behaviour below.
    const requestedMode: ChatVoiceMode | null =
      typeof body.voice_mode === 'string' &&
      isChatVoiceMode(body.voice_mode)
        ? body.voice_mode
        : null;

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
        ? resolveOwnerVoiceOverride(supabase, conversationId, settings, {
            accountId,
            requestedMode,
          })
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
      // ElevenLabs, async-first (Worker A speed audit, 2026-12-09).
      // The old sync POST aborted at the client's 30 s timeout, so
      // a cold Explore-voice first generation (>30 s) always failed
      // with 'ElevenLabs TTS timed out…' even though this route
      // allows 60 s. The async submit acks in ~10 ms (mocked) and
      // the job is polled in-request for up to 40 s; a job still
      // running at the deadline answers 202 with its taskId and the
      // composer polls GET /api/elevenlabs/tts/[taskId] until it
      // lands — no second POST, no second charge. A failure here is
      // reported as a 503 — it does NOT fall back to Gemini: the
      // key/voice is configured, so a Gemini retry would hide a
      // real ElevenLabs problem.
      const client = createElevenLabsClient(elevenLabs.config);
      const engine = resolveElevenLabsEngine(
        elevenLabs.voices,
        elevenLabsVoiceId,
      );
      voiceUsed = elevenLabsVoiceId;
      // Duplicate-submit protection: an identical job already
      // processing for this user (same text + voice + engine,
      // last 5 min) reuses its taskId — a retry after a 202, or a
      // double submit, never makes a second upstream POST.
      const inputHash = hashElevenLabsTtsInput(validated.text);
      const duplicate = await findRecentProcessingJob(supabase, {
        accountId,
        userId,
        voiceId: elevenLabsVoiceId,
        engine,
        inputHash,
        windowMs: ELEVENLABS_TTS_DEDUP_WINDOW_MS,
      });
      let taskId: string | null = duplicate?.task_id ?? null;
      let jobPersisted = duplicate !== null;
      if (!taskId) {
        const queued = await synthesizeElevenLabsVoiceAsync({
          config: elevenLabs.config,
          text: validated.text,
          voiceId: elevenLabsVoiceId,
          engine,
          accountId,
          client,
        });
        if (!queued.ok) {
          return NextResponse.json(
            { error: queued.message, code: queued.code },
            { status: 503 },
          );
        }
        taskId = queued.taskId;
        // Persist BEFORE waiting: the composer polls this row, so
        // a taskId without a row would be a dead end. A missing
        // jobs table (migration 085 not applied) does not block
        // the in-request wait — it only blocks the 202/poll path,
        // which then answers 503 honestly instead of handing out
        // an unpollable taskId.
        const { error: insertError } = await insertElevenLabsTtsJob(
          supabase,
          {
            account_id: accountId,
            user_id: userId,
            task_id: taskId,
            conversation_id: conversationId,
            status: 'processing',
            audio_url: null,
            credits_left: null,
            input_chars: validated.text.length,
            input_hash: inputHash,
            error: null,
            voice_id: elevenLabsVoiceId,
            engine,
          },
        );
        if (insertError) {
          console.error(
            '[experience/tts] elevenlabs job persist failed:',
            insertError.message,
          );
        } else {
          jobPersisted = true;
        }
      }
      const waited = await waitForElevenLabsTts(client, taskId, {
        deadlineMs: ELEVENLABS_EXPERIENCE_WAIT_MS,
      });
      if (waited.status === 'failed') {
        const message = waited.error ?? 'ElevenLabs generation failed.';
        if (jobPersisted) {
          await updateElevenLabsTtsJob(supabase, {
            accountId,
            taskId,
            patch: { status: 'failed', error: message },
          }).catch(() => {});
        }
        return NextResponse.json(
          { error: message, code: TTS_PROVIDER_ERROR_CODE },
          { status: 503 },
        );
      }
      if (waited.status === 'unknown') {
        // Still generating — NOT a failure, and the row is never
        // marked failed. The composer polls the same taskId; a
        // retry reuses it via the duplicate check above.
        if (!jobPersisted) {
          return NextResponse.json(
            {
              error:
                'The generation was queued but could not be tracked — try again.',
              code: TTS_PROVIDER_ERROR_CODE,
            },
            { status: 503 },
          );
        }
        return NextResponse.json(
          {
            status: 'processing',
            task_id: taskId,
            provider: 'elevenlabs',
            voice: voiceUsed,
          },
          { status: 202 },
        );
      }
      // Completed in-request. A reused duplicate may already have
      // been converted by the request that owns it — reuse its
      // stored audio instead of converting + uploading again.
      const existingRow = duplicate
        ? await findElevenLabsTtsJob(supabase, accountId, taskId)
        : null;
      const existingPath =
        existingRow?.status === 'completed'
          ? storagePathFromChatMediaUrl(existingRow.audio_url)
          : null;
      if (existingRow?.status === 'completed' && existingRow.audio_url && existingPath) {
        result = {
          ok: true,
          audioUrl: existingRow.audio_url,
          storagePath: existingPath,
        };
      } else {
        result = await convertElevenLabsMp3ToVoiceNote({
          mp3Url: waited.audioUrl ?? '',
          storage,
          accountId,
        });
        if (jobPersisted) {
          if (result.ok) {
            await updateElevenLabsTtsJob(supabase, {
              accountId,
              taskId,
              patch: {
                status: 'completed',
                audio_url: result.audioUrl,
                credits_left: stringifyCreditsLeft(waited.creditsLeft),
              },
            }).catch(() => {});
          } else {
            await updateElevenLabsTtsJob(supabase, {
              accountId,
              taskId,
              patch: { status: 'failed', error: result.message },
            }).catch(() => {});
          }
        }
      }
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
          // Worker C fire-and-forget (2026-12-09): Meta may have
          // delivered while the messages row failed to persist, so
          // message_id can be null with persisted false — that is
          // still a delivered note, never a failure, and the
          // composer confirms it from whatsapp_message_id instead
          // of posting again (a second POST would send it twice).
          persisted: sent.persisted,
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
