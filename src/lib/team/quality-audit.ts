/**
 * Quality audit (Phase 5, feature 3).
 *
 * A reviewer samples recent AI replies and scores each 1–5 with
 * notes, in-app. Sampling is strictly read-only: it reads
 * `messages` (AI replies are the rows with `ai_generated = true`)
 * and never edits, deletes or re-sends a message. Scores and
 * notes live only in `quality_audits` — one row per
 * (message, reviewer), so a reviewer can revise their own score
 * without creating a duplicate.
 *
 * The sample is drawn from a recent pool (default 200 AI replies)
 * with a seeded shuffle, so a reviewer can share a seed with a
 * teammate and both see the same sample, and re-running with the
 * same seed reproduces it. The pool is fetched newest-first and
 * already-reviewed messages are excluded unless the caller asks
 * for them back.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingTableError } from '@/lib/sales/db';
import { fetchAllPages, fetchPagesUpTo } from '@/lib/supabase/paged-query';

export type AuditScoreValue = 1 | 2 | 3 | 4 | 5;

export const AUDIT_SCORES: readonly AuditScoreValue[] = [1, 2, 3, 4, 5] as const;

export function isAuditScore(value: unknown): value is AuditScoreValue {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    (AUDIT_SCORES as readonly number[]).includes(value)
  );
}

export interface AiReplyCandidate {
  message_id: string;
  conversation_id: string;
  content_text: string | null;
  created_at: string;
  /** Already reviewed by the caller (excluded from fresh samples). */
  reviewed_by_caller?: boolean;
}

export interface QualityAudit {
  id: string;
  account_id: string;
  message_id: string;
  conversation_id: string;
  reviewer_user_id: string;
  score: AuditScoreValue;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface NewAuditScoreInput {
  message_id: string;
  conversation_id: string;
  score: AuditScoreValue;
  notes?: string | null;
}

export type ValidateAuditScoreInputResult =
  | { ok: true; audit: NewAuditScoreInput }
  | { ok: false; errors: string[] };

export const MAX_AUDIT_NOTES_LENGTH = 1000;
/** How many recent AI replies the sample pool is drawn from. */
export const AUDIT_POOL_SIZE = 200;
/** Default sample size when the caller does not ask for one. */
export const DEFAULT_AUDIT_SAMPLE_SIZE = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Pure validation for an audit-score payload. */
export function validateAuditScoreInput(
  body: unknown
): ValidateAuditScoreInputResult {
  if (!isRecord(body)) {
    return { ok: false, errors: ['audit score must be a JSON object'] };
  }

  const errors: string[] = [];

  const messageId =
    typeof body.message_id === 'string' ? body.message_id.trim() : '';
  if (!messageId) errors.push('message_id is required');

  const conversationId =
    typeof body.conversation_id === 'string'
      ? body.conversation_id.trim()
      : '';
  if (!conversationId) errors.push('conversation_id is required');

  if (!isAuditScore(body.score)) {
    errors.push('score must be an integer from 1 to 5');
  }

  const notes =
    typeof body.notes === 'string' && body.notes.trim() !== ''
      ? body.notes.trim()
      : null;
  if (notes !== null && notes.length > MAX_AUDIT_NOTES_LENGTH) {
    errors.push(`notes must be at most ${MAX_AUDIT_NOTES_LENGTH} characters`);
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    audit: {
      message_id: messageId,
      conversation_id: conversationId,
      score: body.score as AuditScoreValue,
      notes,
    },
  };
}

/**
 * Deterministic seeded PRNG (mulberry32). A string seed hashes to
 * a 32-bit state; the same seed always yields the same sequence,
 * so the same pool + seed always yields the same sample.
 */
export function seededRandom(seed: string): () => number {
  let state = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    state ^= seed.charCodeAt(i);
    state = Math.imul(state, 16777619);
  }
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Draw `count` distinct candidates from the pool with a seeded
 * Fisher–Yates shuffle. Pure and deterministic: the same pool,
 * count and seed always return the same sample in the same order.
 * Duplicated message ids in the pool collapse to one entry.
 * Asking for more than the pool holds returns the whole pool.
 */
export function pickAuditSample(
  candidates: readonly AiReplyCandidate[],
  count: number,
  seed: string
): AiReplyCandidate[] {
  const seen = new Set<string>();
  const pool: AiReplyCandidate[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.message_id)) continue;
    seen.add(candidate.message_id);
    pool.push(candidate);
  }
  const take = Math.max(0, Math.min(count, pool.length));
  const random = seededRandom(seed);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const tmp = pool[i];
    pool[i] = pool[j] as AiReplyCandidate;
    pool[j] = tmp as AiReplyCandidate;
  }
  return pool.slice(0, take);
}

/**
 * The account's recent AI replies (newest first), as sample-pool
 * candidates. Failed sends are not auditable — a message the
 * customer never received says nothing about reply quality — so
 * they are filtered out here, in code, where the rule is visible.
 * Non-text replies (media/templates) are skipped the same way:
 * the reviewer scores reply text.
 */
export async function listRecentAiReplies(
  db: SupabaseClient,
  accountId: string,
  poolSize: number = AUDIT_POOL_SIZE
): Promise<AiReplyCandidate[]> {
  const rows = await fetchPagesUpTo<{
    id: string;
    conversation_id: string;
    content_text: string | null;
    content_type: string;
    status: string;
    created_at: string;
  }>(
    (from, to) =>
      db
        .from('messages')
        .select('id, conversation_id, content_text, content_type, status, created_at')
        .eq('ai_generated', true)
        .order('created_at', { ascending: false })
        .range(from, to),
    poolSize
  );

  // Messages carry no account_id — the conversation owns the
  // account. Resolve the pool's conversations in one query and
  // keep only the rows whose conversation is in this account.
  const conversationIds = [...new Set(rows.map((row) => row.conversation_id))];
  if (conversationIds.length === 0) return [];
  const { data, error } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .in('id', conversationIds);
  if (error) throw error;
  const inAccount = new Set(
    ((data ?? []) as { id: string }[]).map((row) => row.id)
  );

  return rows
    .filter(
      (row) =>
        inAccount.has(row.conversation_id) &&
        row.content_type === 'text' &&
        row.status !== 'failed'
    )
    .map((row) => ({
      message_id: row.id,
      conversation_id: row.conversation_id,
      content_text: row.content_text,
      created_at: row.created_at,
    }));
}

/**
 * Record (or revise) the caller's score for one AI reply. The
 * message must be an AI reply in one of this account's
 * conversations — scoring a human message, or a message from
 * another account, is rejected before anything is written.
 * Returns the stored row.
 */
export async function recordAuditScore(
  db: SupabaseClient,
  accountId: string,
  reviewerUserId: string,
  input: NewAuditScoreInput
): Promise<QualityAudit> {
  const { data: message, error: messageError } = await db
    .from('messages')
    .select('id, conversation_id, ai_generated')
    .eq('id', input.message_id)
    .maybeSingle();
  if (messageError) throw messageError;
  const row = message as {
    id?: string;
    conversation_id?: string;
    ai_generated?: boolean;
  } | null;
  if (!row || row.conversation_id !== input.conversation_id || !row.ai_generated) {
    throw new Error('not an AI reply');
  }

  const { data: conversation, error: convError } = await db
    .from('conversations')
    .select('id')
    .eq('id', input.conversation_id)
    .eq('account_id', accountId)
    .maybeSingle();
  if (convError) throw convError;
  if (!conversation) throw new Error('not an AI reply');

  const { data, error } = await db
    .from('quality_audits')
    .upsert(
      {
        account_id: accountId,
        message_id: input.message_id,
        conversation_id: input.conversation_id,
        reviewer_user_id: reviewerUserId,
        score: input.score,
        notes: input.notes ?? null,
      },
      { onConflict: 'message_id,reviewer_user_id' }
    )
    .select(
      'id, account_id, message_id, conversation_id, reviewer_user_id, score, notes, created_at, updated_at'
    )
    .single();
  if (error) throw error;
  return data as QualityAudit;
}

const AUDIT_SELECT =
  'id, account_id, message_id, conversation_id, reviewer_user_id, score, notes, created_at, updated_at';

/**
 * List the account's recorded audit scores, newest first.
 * Optionally narrowed to one conversation or one reviewer. A
 * missing table reads as an empty list.
 */
export async function listAuditScores(
  db: SupabaseClient,
  accountId: string,
  filters?: { conversationId?: string; reviewerUserId?: string }
): Promise<QualityAudit[]> {
  try {
    const rows = await fetchAllPages<QualityAudit>((from, to) => {
      let query = db
        .from('quality_audits')
        .select(AUDIT_SELECT)
        .eq('account_id', accountId);
      if (filters?.conversationId !== undefined) {
        query = query.eq('conversation_id', filters.conversationId);
      }
      if (filters?.reviewerUserId !== undefined) {
        query = query.eq('reviewer_user_id', filters.reviewerUserId);
      }
      return query.order('created_at', { ascending: false }).range(from, to);
    });
    return rows;
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

export interface AuditSummary {
  count: number;
  /** Mean score rounded to one decimal, or null when nothing scored. */
  average: number | null;
  /** How many scores of each value (1–5). */
  distribution: Record<AuditScoreValue, number>;
}

/** Pure roll-up of recorded scores for the Team hub. */
export function summarizeAuditScores(
  audits: readonly QualityAudit[]
): AuditSummary {
  const distribution: Record<AuditScoreValue, number> = {
    1: 0,
    2: 0,
    3: 0,
    4: 0,
    5: 0,
  };
  let total = 0;
  for (const audit of audits) {
    distribution[audit.score] += 1;
    total += audit.score;
  }
  return {
    count: audits.length,
    average:
      audits.length === 0
        ? null
        : Math.round((total / audits.length) * 10) / 10,
    distribution,
  };
}
