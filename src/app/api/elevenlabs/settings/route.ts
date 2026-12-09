import { NextResponse } from 'next/server';
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { encrypt } from '@/lib/whatsapp/encryption';
import { isMissingTableError } from '@/lib/sales/db';
import { getT } from '@/lib/i18n/translate';
import {
  ELEVENLABS_DEFAULT_BASE_URL,
  ELEVENLABS_ENV_API_KEY,
} from '@/lib/elevenlabs/config';

const t = getT('Api');

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

/**
 * GET /api/elevenlabs/settings — any member may read it so the
 * settings UI can show whether ElevenLabs TTS is set up. The key
 * value is NEVER returned — only `configured` (a key is saved in
 * the DB), `env_configured` (a key is set in the server env, which
 * takes priority), the stored base URL, and `updated_at`.
 *
 * POST /api/elevenlabs/settings — (admin+) save the key and/or base
 * URL. Body: { api_key?: string, base_url?: string,
 * clear_key?: boolean }. Sending a new api_key replaces the stored
 * one (encrypted with AES-256-GCM, same pattern as ai_configs);
 * omitting it leaves the stored key untouched; clear_key removes
 * it. The response echoes only configured/base_url/updated_at.
 *
 * DELETE /api/elevenlabs/settings — (admin+) forget the whole row
 * (key + base URL). Env vars are untouched — remove those in Vercel.
 *
 * A missing table (migration 085 not applied yet) reads as "not
 * configured" on GET and is a 503 on POST/DELETE — the settings page
 * must never 500 over a pending migration.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await getCurrentAccount();

    const { data, error } = await supabase
      .from('elevenlabs_settings')
      .select('api_key_encrypted, base_url, updated_at')
      .eq('account_id', accountId)
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({
          configured: false,
          env_configured: !!process.env[ELEVENLABS_ENV_API_KEY]?.trim(),
          base_url: ELEVENLABS_DEFAULT_BASE_URL,
          updated_at: null,
        });
      }
      console.error('[elevenlabs/settings GET] fetch error:', error);
      return NextResponse.json(
        { error: t('elevenlabs.loadFailed') },
        { status: 500 }
      );
    }

    return NextResponse.json({
      configured: !!data?.api_key_encrypted,
      env_configured: !!process.env[ELEVENLABS_ENV_API_KEY]?.trim(),
      base_url: data?.base_url ?? ELEVENLABS_DEFAULT_BASE_URL,
      updated_at: data?.updated_at ?? null,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');

    const limit = checkRateLimit(
      `elevenlabs-settings:${userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return bad(t('common.invalidRequestBody'));
    }

    // The settings form sends snake_case (api_key / base_url /
    // clear_key); camelCase aliases (apiKey / baseUrl / clearKey)
    // are accepted too, so API callers need not guess the case.
    const apiKeyRaw = body.api_key ?? body.apiKey;
    const rawKey = typeof apiKeyRaw === 'string' ? apiKeyRaw.trim() : '';
    const clearKey = body.clear_key === true || body.clearKey === true;
    const baseUrlProvided = 'base_url' in body || 'baseUrl' in body;
    const baseUrlRaw = body.base_url ?? body.baseUrl;
    const rawBaseUrl =
      typeof baseUrlRaw === 'string' ? baseUrlRaw.trim() : '';

    if (!rawKey && !clearKey && !baseUrlProvided) {
      return bad(t('elevenlabs.nothingToSave'));
    }
    if (rawKey && rawKey.length < 10) {
      return bad(t('elevenlabs.invalidApiKey'));
    }

    let baseUrl: string | null = null;
    if (baseUrlProvided) {
      if (!rawBaseUrl) {
        baseUrl = null;
      } else {
        try {
          const parsed = new URL(rawBaseUrl);
          if (parsed.protocol !== 'https:') throw new Error('not https');
        } catch {
          return bad(t('elevenlabs.invalidBaseUrl'));
        }
        baseUrl = rawBaseUrl;
      }
    }

    const patch: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };
    if (rawKey) patch.api_key_encrypted = encrypt(rawKey);
    if (clearKey) patch.api_key_encrypted = null;
    if (baseUrlProvided) patch.base_url = baseUrl;

    const { data: existing } = await supabase
      .from('elevenlabs_settings')
      .select('account_id')
      .eq('account_id', accountId)
      .maybeSingle();

    if (existing) {
      const { error } = await supabase
        .from('elevenlabs_settings')
        .update(patch)
        .eq('account_id', accountId);
      if (error) {
        if (isMissingTableError(error)) {
          return NextResponse.json(
            { error: t('elevenlabs.settingsTableMissing') },
            { status: 503 }
          );
        }
        console.error('[elevenlabs/settings POST] update error:', error);
        return NextResponse.json(
          { error: t('elevenlabs.saveFailed') },
          { status: 500 }
        );
      }
    } else {
      if (!rawKey && !baseUrlProvided) {
        // Nothing to store yet (clear on an empty row is a no-op).
        return NextResponse.json({
          success: true,
          configured: false,
          base_url: ELEVENLABS_DEFAULT_BASE_URL,
          updated_at: null,
        });
      }
      const { error } = await supabase.from('elevenlabs_settings').insert({
        account_id: accountId,
        api_key_encrypted: rawKey ? encrypt(rawKey) : null,
        base_url: baseUrlProvided ? baseUrl : null,
      });
      if (error) {
        if (isMissingTableError(error)) {
          return NextResponse.json(
            { error: t('elevenlabs.settingsTableMissing') },
            { status: 503 }
          );
        }
        console.error('[elevenlabs/settings POST] insert error:', error);
        return NextResponse.json(
          { error: t('elevenlabs.saveFailed') },
          { status: 500 }
        );
      }
    }

    const { data } = await supabase
      .from('elevenlabs_settings')
      .select('api_key_encrypted, base_url, updated_at')
      .eq('account_id', accountId)
      .maybeSingle();

    return NextResponse.json({
      success: true,
      configured: !!data?.api_key_encrypted,
      base_url: data?.base_url ?? ELEVENLABS_DEFAULT_BASE_URL,
      updated_at: data?.updated_at ?? null,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE() {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const { error } = await supabase
      .from('elevenlabs_settings')
      .delete()
      .eq('account_id', accountId);
    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: t('elevenlabs.settingsTableMissing') },
          { status: 503 }
        );
      }
      console.error('[elevenlabs/settings DELETE] error:', error);
      return NextResponse.json(
        { error: t('elevenlabs.deleteFailed') },
        { status: 500 }
      );
    }
    return NextResponse.json({ success: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
