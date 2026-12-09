import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createElevenLabsClient,
  ElevenLabsError,
  parseCreditsValue,
  type ElevenLabsClient,
  type ElevenLabsConfig,
} from '@/lib/elevenlabs/client';
import { loadElevenLabsConfig } from '@/lib/elevenlabs/config';
import {
  ELEVENLABS_CHAR_LIMIT_CODE,
  ELEVENLABS_CREDITS_EXHAUSTED_CODE,
  ELEVENLABS_INVALID_INPUT_CODE,
  ELEVENLABS_LATIN_ONLY_CODE,
  ELEVENLABS_NOT_CONFIGURED_CODE,
  ELEVENLABS_VOICE_NOT_FOUND_CODE,
} from '@/lib/elevenlabs/tts';
import { TTS_PROVIDER_TIMEOUT_CODE } from '@/lib/experience/tts';
import type { TtsStorage } from '@/lib/experience/tts';
import { NextResponse } from 'next/server';

/**
 * Shared helpers for the /api/elevenlabs/* routes (Worker C).
 *
 * The ElevenLabs client is built per request from the account's
 * config (env key first, then the encrypted settings row) — no
 * key material is ever logged or returned.
 */

/** How long GET /api/elevenlabs/tts/[taskId] waits upstream before
 *  answering 'unknown' (the browser re-polls with the same
 *  taskId). Well inside the route's 60 s maxDuration, so the row
 *  update + response still fit. */
export const ELEVENLABS_TTS_POLL_BUDGET_MS = 25_000;

/** Window for duplicate-submit protection on async TTS. */
export const ELEVENLABS_TTS_DEDUP_WINDOW_MS = 5 * 60_000;

/**
 * SHA-256 hex of the exact input text — the dedup identity for
 * async TTS jobs. Same hashing approach as Worker A's in-memory
 * dedup (`createHash('sha256')` in `src/lib/elevenlabs/tts.ts`):
 * the full text is hashed, so two different texts of the same
 * length hash differently and never collide.
 */
export function hashElevenLabsTtsInput(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export interface ElevenLabsClientContext {
  config: ElevenLabsConfig;
  client: ElevenLabsClient;
}

/**
 * Load the account's ElevenLabs config and build a client; null
 * when no key is configured anywhere (the route answers
 * "not configured", never a 500).
 */
export async function loadElevenLabsClient(
  supabase: SupabaseClient,
  accountId: string
): Promise<ElevenLabsClientContext | null> {
  const config = await loadElevenLabsConfig(supabase, accountId);
  if (!config) return null;
  return { config, client: createElevenLabsClient(config) };
}

/** chat-media storage, same shape the composer TTS route builds. */
export function buildChatMediaStorage(supabase: SupabaseClient): TtsStorage {
  return {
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
}

/**
 * Map an ElevenLabs failure to an HTTP response. Upstream 429
 * stays 429 (retryable); anything else upstream is our 502 — the
 * 4xx is about the UPSTREAM key/plan, not the caller's session,
 * so it must never surface as the caller's 401/403.
 */
export function elevenLabsErrorResponse(err: unknown): NextResponse {
  if (err instanceof ElevenLabsError) {
    if (err.status === 429) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: 429 }
      );
    }
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: 502 }
    );
  }
  throw err;
}

/**
 * HTTP status for a `{ ok: false, code }` synthesis result
 * (sync + async TTS). Validation failures are the caller's 400,
 * a missing voice 404, exhausted credits 402, no key 503 — the
 * rest (provider errors, timeouts) are 502/503.
 */
export function elevenLabsFailureStatus(code: string): number {
  switch (code) {
    case ELEVENLABS_CHAR_LIMIT_CODE:
    case ELEVENLABS_INVALID_INPUT_CODE:
    case ELEVENLABS_LATIN_ONLY_CODE:
      return 400;
    case ELEVENLABS_VOICE_NOT_FOUND_CODE:
      return 404;
    case ELEVENLABS_CREDITS_EXHAUSTED_CODE:
      return 402;
    case ELEVENLABS_NOT_CONFIGURED_CODE:
      return 503;
    case TTS_PROVIDER_TIMEOUT_CODE:
      return 503;
    default:
      return 502;
  }
}

/**
 * credits_left as the provider reports it (number, numeric
 * string, or "unlimited") — never recomputed. Stored as TEXT in
 * `elevenlabs_tts_jobs`, so the DB write stringifies it.
 */
export function stringifyCreditsLeft(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(Math.floor(value));
  }
  return null;
}

/** Parse a stored credits_left TEXT back to its reported shape. */
export function parseStoredCreditsLeft(
  value: string | null | undefined
): number | string | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = parseCreditsValue(value);
  if (parsed.kind === 'numeric') return parsed.value;
  if (parsed.kind === 'unlimited') return 'unlimited';
  return value;
}

// ============================================================
// elevenlabs_tts_jobs rows (migration 085)
// ============================================================

export interface ElevenLabsTtsJobRow {
  id?: string;
  account_id: string;
  user_id: string | null;
  task_id: string;
  conversation_id: string | null;
  status: string;
  audio_url: string | null;
  credits_left: string | null;
  input_chars: number;
  /** SHA-256 hex of the exact input text (dedup identity). */
  input_hash: string | null;
  /** Specific failure message for a failed job; null otherwise. */
  error: string | null;
  voice_id: string;
  engine: string;
  created_at?: string;
  updated_at?: string;
}

export async function insertElevenLabsTtsJob(
  supabase: SupabaseClient,
  row: Omit<ElevenLabsTtsJobRow, 'id' | 'created_at' | 'updated_at'>
): Promise<{ error: Error | null }> {
  const { error } = await supabase.from('elevenlabs_tts_jobs').insert(row);
  return { error: error ? new Error(error.message) : null };
}

export async function findElevenLabsTtsJob(
  supabase: SupabaseClient,
  accountId: string,
  taskId: string
): Promise<ElevenLabsTtsJobRow | null> {
  const { data, error } = await supabase
    .from('elevenlabs_tts_jobs')
    .select(
      'id, account_id, user_id, task_id, conversation_id, status, audio_url, credits_left, input_chars, input_hash, error, voice_id, engine, created_at, updated_at'
    )
    .eq('account_id', accountId)
    .eq('task_id', taskId)
    .maybeSingle();
  if (error || !data) return null;
  return data as ElevenLabsTtsJobRow;
}

/**
 * Duplicate-submit protection: an identical in-flight job for
 * this user — same voice + engine + input_hash (SHA-256 of the
 * exact text), still 'processing', created inside the window.
 * Two different texts of the same length hash differently, so
 * they never collide — the old char-count match could return the
 * wrong job. A lookup failure reads as "no duplicate" — the
 * upstream call still happens, so a DB blip never blocks a
 * generation.
 */
export async function findRecentProcessingJob(
  supabase: SupabaseClient,
  args: {
    accountId: string;
    userId: string;
    voiceId: string;
    engine: string;
    inputHash: string;
    windowMs?: number;
  }
): Promise<ElevenLabsTtsJobRow | null> {
  try {
    const since = new Date(
      Date.now() - (args.windowMs ?? ELEVENLABS_TTS_DEDUP_WINDOW_MS)
    ).toISOString();
    const { data, error } = await supabase
      .from('elevenlabs_tts_jobs')
      .select('task_id, status, created_at')
      .eq('account_id', args.accountId)
      .eq('user_id', args.userId)
      .eq('voice_id', args.voiceId)
      .eq('engine', args.engine)
      .eq('input_hash', args.inputHash)
      .eq('status', 'processing')
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error || !data) return null;
    return data as ElevenLabsTtsJobRow;
  } catch {
    return null;
  }
}

export async function updateElevenLabsTtsJob(
  supabase: SupabaseClient,
  args: {
    accountId: string;
    taskId: string;
    patch: Partial<
      Pick<
        ElevenLabsTtsJobRow,
        'status' | 'audio_url' | 'credits_left' | 'input_hash' | 'error'
      >
    >;
  }
): Promise<{ error: Error | null }> {
  const { error } = await supabase
    .from('elevenlabs_tts_jobs')
    .update({ ...args.patch, updated_at: new Date().toISOString() })
    .eq('account_id', args.accountId)
    .eq('task_id', args.taskId);
  return { error: error ? new Error(error.message) : null };
}
