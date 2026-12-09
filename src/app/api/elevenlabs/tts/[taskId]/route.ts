import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  convertElevenLabsMp3ToVoiceNote,
  waitForElevenLabsTts,
} from '@/lib/elevenlabs/tts';
import {
  buildChatMediaStorage,
  ELEVENLABS_TTS_POLL_BUDGET_MS,
  findElevenLabsTtsJob,
  loadElevenLabsClient,
  parseStoredCreditsLeft,
  stringifyCreditsLeft,
  updateElevenLabsTtsJob,
} from '../../helpers';

export const maxDuration = 60;

/**
 * GET /api/elevenlabs/tts/[taskId] — poll an async generation.
 * The browser polls OUR backend, never upstream.
 *
 * Ownership: the job row must belong to this account_id — any
 * other account's taskId (or an unknown one) is a 404, never a
 * leak. A row already 'completed' / 'failed' answers from the
 * stored values without calling upstream, so "Check again"
 * re-polls resume from the same taskId.
 *
 * While 'processing', `waitForElevenLabsTts` polls upstream with
 * the remaining budget: 'completed' converts the provider's MP3
 * to an Ogg/Opus voice note in chat-media (see below), updates
 * the row (status, audio_url, credits_left) and returns the Ogg
 * URL; 'failed' updates the row (status, error) and returns the
 * error; on deadline the answer is { status: 'unknown',
 * message: 'Still processing — check again' } and the row is
 * LEFT processing — never falsely marked failed.
 *
 * NOTE: a completed job's audioUrl is ALWAYS a chat-media
 * Ogg/Opus voice-note URL — never the provider's MP3 URL. The
 * poll that observes 'completed' fetches the MP3 at the
 * provider's `audioUrl`, decodes it (mp3-decode.ts), encodes
 * Ogg/Opus with the existing `pcm16ToOggOpus`, uploads it to
 * the chat-media bucket, and stores THAT URL in the row's
 * `audio_url`. A WhatsApp voice note must be Ogg/Opus
 * (`voice: true`); the MP3 would land as an audio file. If the
 * conversion itself fails, the job is marked 'failed' with the
 * specific conversion error — the MP3 URL is never stored or
 * returned as a completed voice note. No legacy MP3 rows can
 * exist: migration 085 is not applied yet, so nothing is live.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ taskId: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { taskId } = await params;
    if (!taskId) {
      return NextResponse.json(
        { error: 'taskId is required' },
        { status: 400 }
      );
    }

    const row = await findElevenLabsTtsJob(supabase, accountId, taskId);
    if (!row) {
      return NextResponse.json({ error: 'Job not found' }, { status: 404 });
    }

    if (row.status === 'completed') {
      return NextResponse.json({
        status: 'completed',
        audioUrl: row.audio_url,
        creditsLeft: parseStoredCreditsLeft(row.credits_left),
      });
    }
    if (row.status === 'failed') {
      return NextResponse.json({
        status: 'failed',
        // The specific upstream error is stored on the row by the
        // poll that observed the failure; the generic text is only
        // a fallback for a row that has none.
        error: row.error ?? 'ElevenLabs generation failed.',
      });
    }

    const ctx = await loadElevenLabsClient(supabase, accountId);
    if (!ctx) {
      return NextResponse.json(
        {
          error:
            'ElevenLabs is not configured — no API key is saved for this account.',
          code: 'elevenlabs_not_configured',
        },
        { status: 503 }
      );
    }

    const waited = await waitForElevenLabsTts(ctx.client, taskId, {
      deadlineMs: ELEVENLABS_TTS_POLL_BUDGET_MS,
    });
    if (waited.status === 'completed') {
      const creditsLeft = stringifyCreditsLeft(waited.creditsLeft);
      // The provider's audioUrl is an MP3 — a voice note must be
      // Ogg/Opus in chat-media. Convert first; only the converted
      // URL is ever stored or returned.
      const converted = await convertElevenLabsMp3ToVoiceNote({
        mp3Url: waited.audioUrl ?? '',
        storage: buildChatMediaStorage(supabase),
        accountId,
      });
      if (!converted.ok) {
        const { error: updateError } = await updateElevenLabsTtsJob(
          supabase,
          {
            accountId,
            taskId,
            patch: {
              status: 'failed',
              error: converted.message,
              credits_left: creditsLeft,
            },
          }
        );
        if (updateError) {
          console.error(
            '[elevenlabs/tts poll] job update failed:',
            updateError
          );
        }
        return NextResponse.json({
          status: 'failed',
          error: converted.message,
        });
      }
      const { error: updateError } = await updateElevenLabsTtsJob(supabase, {
        accountId,
        taskId,
        patch: {
          status: 'completed',
          audio_url: converted.audioUrl,
          credits_left: creditsLeft,
        },
      });
      if (updateError) {
        console.error('[elevenlabs/tts poll] job update failed:', updateError);
      }
      return NextResponse.json({
        status: 'completed',
        audioUrl: converted.audioUrl,
        creditsLeft: parseStoredCreditsLeft(creditsLeft),
      });
    }
    if (waited.status === 'failed') {
      const failedError = waited.error ?? 'ElevenLabs generation failed.';
      const { error: updateError } = await updateElevenLabsTtsJob(supabase, {
        accountId,
        taskId,
        patch: { status: 'failed', error: failedError },
      });
      if (updateError) {
        console.error('[elevenlabs/tts poll] job update failed:', updateError);
      }
      return NextResponse.json({
        status: 'failed',
        error: failedError,
      });
    }
    return NextResponse.json({
      status: 'unknown',
      message: 'Still processing — check again',
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
