import type { SupabaseClient } from '@supabase/supabase-js';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * ElevenLabs voice registry (Worker B).
 *
 * The user names the male/female voice models later — until then the
 * registry is EMPTY and every voice reply falls back to Gemini (the
 * `resolveRegistryVoiceId` contract returns null, and Worker C treats
 * null as "no ElevenLabs voice for this gender"). Nothing here
 * invents a voice: a row only exists because an admin saved it in
 * Settings → API keys → ElevenLabsOfficial TTS.
 *
 * Voice IDs are stored and returned BYTE-FOR-BYTE. The provider's
 * spec is explicit — "Send the voice_id returned by /v1/voices or
 * /v1/library unchanged" — so this module never trims, rebuilds,
 * decodes, or strips a voice_id; it only rejects an empty /
 * whitespace-only value. A stored id that looks odd (prefix,
 * punctuation, mixed case) is correct as stored.
 *
 * Table: `elevenlabs_voices` (migration 085), one row per
 * (account_id, gender, voice_id).
 */

export const ELEVENLABS_ENGINES = [
  'el',
  'elpro',
  'hailuo',
  'cartesia',
] as const;

export type ElevenLabsEngine = (typeof ELEVENLABS_ENGINES)[number];

export function isElevenLabsEngine(value: unknown): value is ElevenLabsEngine {
  return (
    typeof value === 'string' &&
    (ELEVENLABS_ENGINES as readonly string[]).includes(value)
  );
}

export interface ElevenLabsVoiceRow {
  id: string;
  account_id: string;
  gender: 'male' | 'female';
  voice_id: string;
  engine: string;
  label: string | null;
  is_default: boolean;
  created_at: string;
  updated_at: string;
}

const VOICE_COLUMNS =
  'id, account_id, gender, voice_id, engine, label, is_default, created_at, updated_at';

/**
 * Validate a voice_id: a non-empty string, returned EXACTLY as
 * given. Inner content is never trimmed — only a value that is
 * empty or whitespace-only is rejected.
 */
export function validateVoiceId(
  value: unknown
): { ok: true; voiceId: string } | { ok: false; error: string } {
  if (typeof value !== 'string' || value.trim() === '') {
    return { ok: false, error: 'voice_id must be a non-empty string' };
  }
  return { ok: true, voiceId: value };
}

/**
 * List the account's registry rows, ordered gender first, then the
 * default voice of each gender, then oldest first. Fail-open: a
 * missing table (migration 085 not applied yet) reads as an empty
 * registry, never a throw — callers fall back to Gemini.
 */
export async function listElevenLabsVoices(
  supabase: SupabaseClient,
  accountId: string
): Promise<ElevenLabsVoiceRow[]> {
  try {
    const { data, error } = await supabase
      .from('elevenlabs_voices')
      .select(VOICE_COLUMNS)
      .eq('account_id', accountId)
      .order('gender', { ascending: true })
      .order('is_default', { ascending: false })
      .order('created_at', { ascending: true });
    if (error) {
      if (isMissingTableError(error)) return [];
      throw error;
    }
    return (data ?? []) as ElevenLabsVoiceRow[];
  } catch (err) {
    if (isMissingTableError(err)) return [];
    console.warn('[elevenlabs voices] list failed, using empty registry:', err);
    return [];
  }
}

export interface SetElevenLabsVoiceInput {
  gender: 'male' | 'female';
  voiceId: string;
  engine: string;
  label?: string | null;
  makeDefault?: boolean;
}

/**
 * Insert or update one registry row, keyed by
 * (account_id, gender, voice_id). When `makeDefault` is true the
 * other rows of that gender lose `is_default` first, so each gender
 * has at most one default. Throws on an invalid voice_id / engine
 * or a failed write (the API route turns that into a 400 / 503) —
 * a registry write must never fail silently.
 */
export async function setElevenLabsVoice(
  supabase: SupabaseClient,
  accountId: string,
  input: SetElevenLabsVoiceInput
): Promise<ElevenLabsVoiceRow> {
  const checked = validateVoiceId(input.voiceId);
  if (!checked.ok) throw new Error(checked.error);
  if (!isElevenLabsEngine(input.engine)) {
    throw new Error(`engine must be one of ${ELEVENLABS_ENGINES.join(', ')}`);
  }
  if (input.gender !== 'male' && input.gender !== 'female') {
    throw new Error(`gender must be 'male' or 'female'`);
  }

  const makeDefault = input.makeDefault === true;
  if (makeDefault) {
    const { error } = await supabase
      .from('elevenlabs_voices')
      .update({ is_default: false, updated_at: new Date().toISOString() })
      .eq('account_id', accountId)
      .eq('gender', input.gender)
      .neq('voice_id', checked.voiceId);
    if (error) throw error;
  }

  const { data, error } = await supabase
    .from('elevenlabs_voices')
    .upsert(
      {
        account_id: accountId,
        gender: input.gender,
        voice_id: checked.voiceId,
        engine: input.engine,
        label:
          typeof input.label === 'string' && input.label.trim()
            ? input.label.trim()
            : null,
        is_default: makeDefault,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'account_id,gender,voice_id' }
    )
    .select(VOICE_COLUMNS)
    .single();
  if (error) throw error;
  return data as ElevenLabsVoiceRow;
}

/**
 * Owner-scoped delete: the row must belong to this account. A
 * missing id is a no-op (returns, never throws) — the settings UI
 * treats "already gone" as deleted.
 */
export async function deleteElevenLabsVoice(
  supabase: SupabaseClient,
  accountId: string,
  id: string
): Promise<void> {
  const { error } = await supabase
    .from('elevenlabs_voices')
    .delete()
    .eq('account_id', accountId)
    .eq('id', id);
  if (error) throw error;
}

/**
 * Resolve the voice_id to use for a gender from an already-loaded
 * registry: the gender's default first, else its first row. Returns
 * the stored voice_id EXACTLY as stored, or null when the registry
 * has no voice for that gender (caller falls back to Gemini).
 * Pure — no DB, no network.
 */
export function resolveRegistryVoiceId(
  voices: ElevenLabsVoiceRow[],
  gender: 'male' | 'female'
): string | null {
  const forGender = voices.filter((v) => v.gender === gender);
  if (forGender.length === 0) return null;
  const def = forGender.find((v) => v.is_default);
  return (def ?? forGender[0]).voice_id;
}
