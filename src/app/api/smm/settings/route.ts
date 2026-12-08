import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { loadSmmSettings, saveSmmSettings } from '@/lib/smm/settings';
import type { SmmSettingsPublic } from '@/lib/smm/types';

function toPublic(
  settings: Awaited<ReturnType<typeof loadSmmSettings>>,
): SmmSettingsPublic {
  if (!settings) {
    return {
      configured: false,
      api_base_url: null,
      panel_type: null,
      has_api_key: false,
      updated_at: null,
    };
  }
  return {
    configured: Boolean(
      settings.api_base_url?.trim() && settings.api_key_encrypted,
    ),
    api_base_url: settings.api_base_url,
    panel_type: settings.panel_type,
    has_api_key: Boolean(settings.api_key_encrypted),
    updated_at: settings.updated_at,
  };
}

/**
 * GET /api/smm/settings — the account's SMM panel API config.
 * The API key is NEVER returned — only `has_api_key`.
 *
 * POST /api/smm/settings — save the panel config (admin only —
 * it holds an API key). Body:
 *   { api_base_url?: string, api_key?: string, panel_type?: string }
 * An omitted / empty `api_key` keeps the stored key; a provided
 * one replaces it (stored AES-256-GCM-encrypted).
 *
 * The panel format is CONFIRMED against the panel's own API docs
 * (https://pakistanpanels.org/api/docs, read 2026-12-08): standard
 * v2 API, form-encoded POST with `key` + `action` params
 * (action=status&order=<id>, action=balance, action=add, etc.).
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const settings = await loadSmmSettings(supabase, accountId);
    return NextResponse.json({ settings: toPublic(settings) });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const body = (await request.json()) as {
      api_base_url?: unknown
      api_key?: unknown
      panel_type?: unknown
    };

    if (
      body.api_base_url !== undefined &&
      body.api_base_url !== null &&
      typeof body.api_base_url !== 'string'
    ) {
      return NextResponse.json({ error: 'api_base_url must be a string' }, { status: 400 });
    }
    if (
      body.api_key !== undefined &&
      body.api_key !== null &&
      typeof body.api_key !== 'string'
    ) {
      return NextResponse.json({ error: 'api_key must be a string' }, { status: 400 });
    }
    if (
      body.panel_type !== undefined &&
      body.panel_type !== null &&
      typeof body.panel_type !== 'string'
    ) {
      return NextResponse.json({ error: 'panel_type must be a string' }, { status: 400 });
    }
    const baseUrl = (body.api_base_url as string | undefined)?.trim() ?? '';
    if (baseUrl !== '') {
      try {
        const parsed = new URL(baseUrl);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          throw new Error('bad protocol');
        }
      } catch {
        return NextResponse.json(
          { error: 'api_base_url must be a valid http(s) URL' },
          { status: 400 },
        );
      }
    }

    const saved = await saveSmmSettings(supabase, accountId, {
      api_base_url: body.api_base_url as string | null | undefined,
      api_key: body.api_key as string | null | undefined,
      panel_type: body.panel_type as string | null | undefined,
    });
    return NextResponse.json({ settings: toPublic(saved) });
  } catch (error) {
    return toErrorResponse(error);
  }
}
