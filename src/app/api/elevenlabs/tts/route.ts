import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import { parseCreditsValue } from '@/lib/elevenlabs/client';
import {
  ELEVENLABS_NOT_CONFIGURED_CODE,
  synthesizeElevenLabsVoice,
  synthesizeElevenLabsVoiceAsync,
} from '@/lib/elevenlabs/tts';
import {
  isElevenLabsEngine,
  listElevenLabsVoices,
  resolveRegistryVoiceId,
  validateVoiceId,
} from '@/lib/elevenlabs/voices';
import { resolveElevenLabsEngine } from '@/lib/experience/tts';
import {
  buildChatMediaStorage,
  ELEVENLABS_TTS_DEDUP_WINDOW_MS,
  elevenLabsFailureStatus,
  findRecentProcessingJob,
  hashElevenLabsTtsInput,
  insertElevenLabsTtsJob,
  loadElevenLabsClient,
} from '../helpers';

export const maxDuration = 60;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/elevenlabs/tts — generate a voice note with
 * ElevenLabs. Body: { input (or text / input_text), voiceId?,
 * engine?, speed?, async?: boolean, conversationId? }.
 *
 * The char limit comes from cached `/v1/me` and the Cartesia
 * Latin-only check lives in the TTS service — this route does
 * not re-implement either; it surfaces the service's failure.
 *
 * Sync (default): returns { audioUrl, storagePath, creditsLeft }
 * — safe fields only, never the key or the raw upstream body.
 * The audio is Ogg/Opus in the chat-media bucket (a real voice
 * note, never an MP3 file).
 *
 * Async (`async: true`): queues the generation, PERSISTS the job
 * row in `elevenlabs_tts_jobs` first, then returns
 * { taskId, status: 'processing' }. The browser polls OUR
 * backend (GET /api/elevenlabs/tts/[taskId]), never upstream.
 * Duplicate-submit protection: an identical in-flight job for
 * this user (same voice + engine + input_hash, last 5 min)
 * returns the existing taskId instead of a second upstream call.
 * The hash is over the exact text, so two different texts of the
 * same length never collide.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'body must be a JSON object' },
        { status: 400 }
      );
    }
    const rawText = body.input ?? body.input_text ?? body.text;
    const text = typeof rawText === 'string' ? rawText.trim() : '';
    if (!text) {
      return NextResponse.json({ error: 'text is required' }, { status: 400 });
    }
    const engineRaw = body.engine;
    const engine =
      engineRaw === undefined || engineRaw === null ? undefined : engineRaw;
    if (engine !== undefined && !isElevenLabsEngine(engine)) {
      return NextResponse.json(
        { error: 'engine must be one of el, elpro, hailuo, cartesia' },
        { status: 400 }
      );
    }
    const speed =
      body.speed === undefined || body.speed === null
        ? undefined
        : Number(body.speed);
    if (
      speed !== undefined &&
      (!Number.isFinite(speed) || speed < 0.5 || speed > 2)
    ) {
      return NextResponse.json(
        { error: 'speed must be a number between 0.5 and 2.0' },
        { status: 400 }
      );
    }
    const conversationId =
      typeof body.conversationId === 'string' && body.conversationId.trim()
        ? body.conversationId.trim()
        : typeof body.conversation_id === 'string' &&
            body.conversation_id.trim()
          ? body.conversation_id.trim()
          : null;
    if (conversationId && !UUID_RE.test(conversationId)) {
      return NextResponse.json(
        { error: 'conversationId must be a UUID' },
        { status: 400 }
      );
    }
    const isAsync = body.async === true;

    const [ctx, voices] = await Promise.all([
      loadElevenLabsClient(supabase, accountId),
      listElevenLabsVoices(supabase, accountId),
    ]);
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

    // Voice: explicit voiceId wins; otherwise the registry's
    // female default, else its male default. No registry voice at
    // all → nothing to synthesise with.
    let voiceId: string | null = null;
    if (typeof body.voiceId === 'string' && body.voiceId) {
      const checked = validateVoiceId(body.voiceId);
      if (!checked.ok) {
        return NextResponse.json({ error: checked.error }, { status: 400 });
      }
      voiceId = checked.voiceId;
    } else if (typeof body.voice_id === 'string' && body.voice_id) {
      const checked = validateVoiceId(body.voice_id);
      if (!checked.ok) {
        return NextResponse.json({ error: checked.error }, { status: 400 });
      }
      voiceId = checked.voiceId;
    } else {
      voiceId =
        resolveRegistryVoiceId(voices, 'female') ??
        resolveRegistryVoiceId(voices, 'male');
    }
    if (!voiceId) {
      return NextResponse.json(
        {
          error:
            'No ElevenLabs voice is registered for this account — pick a voice in settings first.',
          code: ELEVENLABS_NOT_CONFIGURED_CODE,
        },
        { status: 503 }
      );
    }
    const resolvedEngine = engine ?? resolveElevenLabsEngine(voices, voiceId);

    if (isAsync) {
      const inputHash = hashElevenLabsTtsInput(text);
      const duplicate = await findRecentProcessingJob(supabase, {
        accountId,
        userId,
        voiceId,
        engine: resolvedEngine,
        inputHash,
        windowMs: ELEVENLABS_TTS_DEDUP_WINDOW_MS,
      });
      if (duplicate) {
        return NextResponse.json({
          taskId: duplicate.task_id,
          status: 'processing',
        });
      }

      const queued = await synthesizeElevenLabsVoiceAsync({
        config: ctx.config,
        text,
        voiceId,
        engine: resolvedEngine,
        accountId,
        speed,
        client: ctx.client,
      });
      if (!queued.ok) {
        return NextResponse.json(
          { error: queued.message, code: queued.code },
          { status: elevenLabsFailureStatus(queued.code) }
        );
      }

      // Persist BEFORE returning: the browser polls this row, so
      // a taskId without a row would be a dead end. A missing
      // jobs table (migration 085 not applied) is a 503, not a
      // taskId the browser can never resolve.
      const { error: insertError } = await insertElevenLabsTtsJob(supabase, {
        account_id: accountId,
        user_id: userId,
        task_id: queued.taskId,
        conversation_id: conversationId,
        status: 'processing',
        audio_url: null,
        credits_left: null,
        input_chars: text.length,
        input_hash: inputHash,
        error: null,
        voice_id: voiceId,
        engine: resolvedEngine,
      });
      if (insertError) {
        if (isMissingTableError(insertError)) {
          return NextResponse.json(
            {
              error:
                'The ElevenLabs jobs table is not set up yet — apply migration 085 first.',
            },
            { status: 503 }
          );
        }
        console.error('[elevenlabs/tts POST] job persist failed:', insertError);
        return NextResponse.json(
          {
            error:
              'The generation was queued but could not be tracked — try again.',
          },
          { status: 503 }
        );
      }
      return NextResponse.json({
        taskId: queued.taskId,
        status: 'processing',
      });
    }

    const result = await synthesizeElevenLabsVoice({
      config: ctx.config,
      text,
      voiceId,
      engine: resolvedEngine,
      storage: buildChatMediaStorage(supabase),
      accountId,
      speed,
      client: ctx.client,
    });
    if (!result.ok) {
      return NextResponse.json(
        { error: result.message, code: result.code },
        { status: elevenLabsFailureStatus(result.code) }
      );
    }
    // creditsLeft is not part of the sync synthesis result — read
    // it from the cached /v1/me (same client instance, 60 s TTL);
    // a failed read is null, never a second charge.
    let creditsLeft: number | string | null = null;
    try {
      const me = await ctx.client.getMe();
      const parsed = parseCreditsValue(me.credits);
      creditsLeft =
        parsed.kind === 'numeric'
          ? parsed.value
          : parsed.kind === 'unlimited'
            ? 'unlimited'
            : null;
    } catch {
      creditsLeft = null;
    }
    return NextResponse.json({
      audioUrl: result.audioUrl,
      storagePath: result.storagePath,
      creditsLeft,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
