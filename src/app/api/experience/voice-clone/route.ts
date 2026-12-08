import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import {
  canEnableVoiceClone,
  cloneStatusLabel,
  isValidCloneStatus,
  nextCloneStatusAfterSampleUpload,
  validateCloneSample,
  type VoiceCloneStatus,
} from '@/lib/experience/voice-clone';

/**
 * GET /api/experience/voice-clone — voice-clone status for this
 * account: sample status, whether the clone can speak, and the
 * honest explanation. A missing table (migration not applied)
 * reads as "no sample", never a 500.
 *
 * POST /api/experience/voice-clone (admin only) —
 *   { action: 'sample', duration_seconds, mime_type, size_bytes,
 *     sample_url? } — record a voice-sample upload. The status
 *     becomes `sample_uploaded`, NEVER `ready`: readiness needs a
 *     real provider to verify the sample, and none is wired in.
 *   { action: 'enable', enabled: true } — turn the clone on.
 *     Only when status is `ready`; otherwise 400
 *     `voice_clone_not_ready`. The toggle stays OFF without a
 *     verified sample.
 *   { action: 'enable', enabled: false } — turn the clone off
 *     (status `ready` → `sample_uploaded`, sample kept).
 *
 * HONEST LIMIT: the user's 1–2 minute voice sample has NOT been
 * provided and no clone provider is configured, so the clone
 * cannot speak in his voice. Nothing here fakes it.
 */
const SETTINGS_SELECT =
  'tts_enabled, tts_provider, voice_clone_status, clone_sample_url';

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const { data, error } = await supabase
      .from('voice_settings')
      .select(SETTINGS_SELECT)
      .eq('account_id', accountId)
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({
          status: 'none' as VoiceCloneStatus,
          can_enable: false,
          clone_sample_url: null,
          label: cloneStatusLabel('none'),
        });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const status: VoiceCloneStatus = isValidCloneStatus(
      data?.voice_clone_status,
    )
      ? (data.voice_clone_status as VoiceCloneStatus)
      : 'none';

    return NextResponse.json({
      status,
      can_enable: canEnableVoiceClone(status),
      clone_sample_url: data?.clone_sample_url ?? null,
      label: cloneStatusLabel(status),
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'body must be a JSON object' },
        { status: 400 },
      );
    }

    const { data: current, error: readError } = await supabase
      .from('voice_settings')
      .select(SETTINGS_SELECT)
      .eq('account_id', accountId)
      .maybeSingle();

    if (readError) {
      if (isMissingTableError(readError)) {
        return NextResponse.json(
          { error: 'voice settings are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: readError.message }, { status: 500 });
    }

    const currentStatus: VoiceCloneStatus = isValidCloneStatus(
      current?.voice_clone_status,
    )
      ? (current.voice_clone_status as VoiceCloneStatus)
      : 'none';

    if (body.action === 'sample') {
      const validated = validateCloneSample({
        durationSeconds:
          typeof body.duration_seconds === 'number'
            ? body.duration_seconds
            : null,
        mimeType:
          typeof body.mime_type === 'string' ? body.mime_type : null,
        sizeBytes:
          typeof body.size_bytes === 'number' ? body.size_bytes : null,
      });
      if (!validated.ok) {
        return NextResponse.json(
          { error: validated.message, code: validated.error },
          { status: 400 },
        );
      }
      const next = nextCloneStatusAfterSampleUpload(currentStatus);
      const sampleUrl =
        typeof body.sample_url === 'string' && body.sample_url.trim()
          ? body.sample_url.trim()
          : (current?.clone_sample_url ?? null);
      const { data, error } = await supabase
        .from('voice_settings')
        .upsert(
          {
            account_id: accountId,
            voice_clone_status: next,
            clone_sample_url: sampleUrl,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'account_id' },
        )
        .select(SETTINGS_SELECT)
        .single();
      if (error) {
        if (isMissingTableError(error)) {
          return NextResponse.json(
            { error: 'voice settings are not available yet' },
            { status: 500 },
          );
        }
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      return NextResponse.json({
        status: next,
        can_enable: canEnableVoiceClone(next),
        clone_sample_url: data?.clone_sample_url ?? sampleUrl,
        label: cloneStatusLabel(next),
      });
    }

    if (body.action === 'enable') {
      if (body.enabled === true) {
        if (!canEnableVoiceClone(currentStatus)) {
          return NextResponse.json(
            {
              error:
                'The voice clone is not ready — send a 1–2 minute voice sample first, and wait for a provider to verify it. The clone cannot speak in your voice until then.',
              code: 'voice_clone_not_ready',
            },
            { status: 400 },
          );
        }
        return NextResponse.json({
          status: currentStatus,
          can_enable: true,
          clone_sample_url: current?.clone_sample_url ?? null,
          label: cloneStatusLabel(currentStatus),
        });
      }
      if (body.enabled === false) {
        const next: VoiceCloneStatus =
          currentStatus === 'ready' ? 'sample_uploaded' : currentStatus;
        const { error } = await supabase
          .from('voice_settings')
          .upsert(
            {
              account_id: accountId,
              voice_clone_status: next,
              updated_at: new Date().toISOString(),
            },
            { onConflict: 'account_id' },
          );
        if (error) {
          if (isMissingTableError(error)) {
            return NextResponse.json(
              { error: 'voice settings are not available yet' },
              { status: 500 },
            );
          }
          return NextResponse.json({ error: error.message }, { status: 500 });
        }
        return NextResponse.json({
          status: next,
          can_enable: canEnableVoiceClone(next),
          clone_sample_url: current?.clone_sample_url ?? null,
          label: cloneStatusLabel(next),
        });
      }
      return NextResponse.json(
        { error: 'enabled must be true or false' },
        { status: 400 },
      );
    }

    return NextResponse.json(
      { error: "action must be 'sample' or 'enable'" },
      { status: 400 },
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}
