import type { SupabaseClient } from '@supabase/supabase-js';
import { decrypt } from '@/lib/whatsapp/encryption';
import { isMissingTableError } from '@/lib/sales/db';
import type { ElevenLabsConfig } from './client';

/**
 * ElevenLabsOfficial TTS config (Worker B).
 *
 * Resolution order for the API key (first hit wins):
 *   1. Vercel / server env vars — `ELEVENLABSOFFICIAL_API_KEY`
 *      (and optionally `ELEVENLABSOFFICIAL_BASE_URL`). This is the
 *      operator-level key; it takes priority over anything saved in
 *      the app so a rotated env key applies on the next deploy
 *      without touching the database.
 *   2. The encrypted `elevenlabs_settings` row for the account
 *      (migration 085), written by Settings → API keys →
 *      ElevenLabsOfficial TTS. Same AES-256-GCM `ENCRYPTION_KEY`
 *      pattern as `loadAiConfig` (`src/lib/ai/config.ts`).
 *
 * Returns `null` when no key is configured anywhere — callers treat
 * null as "ElevenLabs not configured" and fall back to Gemini TTS.
 * The key value is NEVER logged and NEVER returned to a client;
 * this loader runs server-side only.
 *
 * NOTE on the `ElevenLabsConfig` shape: it is defined by Worker A in
 * `./client.ts` (the TTS client). This loader returns exactly
 * `{ apiKey, baseUrl }` — if Worker A extends that type with a
 * required field, this file must grow the same field; the coordinator
 * reconciles the two.
 */

export const ELEVENLABS_DEFAULT_BASE_URL = 'https://elevenlabsofficial.com';
export const ELEVENLABS_ENV_API_KEY = 'ELEVENLABSOFFICIAL_API_KEY';
export const ELEVENLABS_ENV_BASE_URL = 'ELEVENLABSOFFICIAL_BASE_URL';

const SETTINGS_COLUMNS = 'api_key_encrypted, base_url, updated_at';

interface ElevenLabsSettingsRow {
  api_key_encrypted: string | null;
  base_url: string | null;
  updated_at: string;
}

/** Normalise a configured base URL: trimmed, else the default. */
function resolveBaseUrl(raw: string | null | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed || ELEVENLABS_DEFAULT_BASE_URL;
}

export async function loadElevenLabsConfig(
  supabase: SupabaseClient,
  accountId: string
): Promise<ElevenLabsConfig | null> {
  // (1) Server env var wins — no DB read at all when it is set.
  const envKey =
    typeof process.env[ELEVENLABS_ENV_API_KEY] === 'string'
      ? process.env[ELEVENLABS_ENV_API_KEY].trim()
      : '';
  if (envKey) {
    return {
      apiKey: envKey,
      baseUrl: resolveBaseUrl(process.env[ELEVENLABS_ENV_BASE_URL]),
    };
  }

  // (2) Encrypted per-account settings row.
  let row: ElevenLabsSettingsRow | null;
  try {
    const { data, error } = await supabase
      .from('elevenlabs_settings')
      .select(SETTINGS_COLUMNS)
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) {
      // Migration 085 not applied yet reads as "not configured",
      // never a 500 — the caller falls back to Gemini TTS.
      if (isMissingTableError(error)) return null;
      throw error;
    }
    row = (data ?? null) as ElevenLabsSettingsRow | null;
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
  if (!row?.api_key_encrypted) return null;

  try {
    return {
      apiKey: decrypt(row.api_key_encrypted),
      baseUrl: resolveBaseUrl(row.base_url),
    };
  } catch {
    // A rotated/mismatched ENCRYPTION_KEY must not take down the
    // reply: log a safe breadcrumb (never the key) and report
    // "not configured" so the caller falls back to Gemini.
    console.error(
      `[elevenlabs config] stored key for account ${accountId} could not be decrypted — check ENCRYPTION_KEY; ElevenLabs TTS is disabled until the key is re-entered.`
    );
    return null;
  }
}
