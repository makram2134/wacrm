/**
 * Auto-close + archive (Phase 6, feature 2).
 *
 * Chats inactive for N days (configurable in ops_settings,
 * default 30) are closed and archived. Closing is a status
 * change only: status 'open'/'pending' -> 'closed' plus an
 * `archived_at` stamp.
 *
 * HARD BOUNDARY: this never touches payment-confirmation
 * handling. It reads no messages at all, sends nothing, and
 * reclassifies nothing — it only closes chats whose last
 * activity is older than the cutoff. A chat with a pending
 * payment confirmation is closed exactly like any other
 * inactive chat; the payment flow itself is untouched.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { getOpsSettings } from '@/lib/ops/business-hours';
import { isMissingColumnError } from '@/lib/sales/db';

/** Max chats closed in one tick — keeps a cron tick bounded. */
export const AUTO_CLOSE_BATCH_LIMIT = 500;

export interface InactivityCandidate {
  id: string;
  status: string;
  last_message_at: string | null;
  created_at: string | null;
}

function lastActivityAt(candidate: InactivityCandidate): number | null {
  const raw = candidate.last_message_at ?? candidate.created_at;
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Pure: which candidate ids qualify for auto-close.
 *
 * Qualifies when the chat is still open/pending AND its last
 * activity (last message, else creation) is strictly older than
 * `inactiveDays` before `now`. Chats with no datable activity
 * are never closed — we cannot prove they are inactive.
 */
export function selectConversationsToClose(
  candidates: readonly InactivityCandidate[],
  inactiveDays: number,
  now: Date = new Date()
): string[] {
  const cutoff = now.getTime() - inactiveDays * 24 * 60 * 60 * 1000;
  const ids: string[] = [];
  for (const candidate of candidates) {
    if (candidate.status !== 'open' && candidate.status !== 'pending') {
      continue;
    }
    const lastActivity = lastActivityAt(candidate);
    if (lastActivity === null) continue;
    if (lastActivity < cutoff) ids.push(candidate.id);
  }
  return ids;
}

export interface AutoCloseResult {
  closed: number;
  closed_ids: string[];
  auto_close_days: number;
}

/**
 * Close + archive the account's inactive chats.
 *
 * Reads the account's auto_close_days from ops_settings, then
 * closes at most AUTO_CLOSE_BATCH_LIMIT chats in one guarded
 * update (the `.in('id', ids)` guard means only the selected
 * ids can ever change). Pre-migration (no `archived_at`
 * column yet) it still closes, just without the stamp.
 */
export async function runAutoClose(
  supabase: SupabaseClient,
  accountId: string,
  now: Date = new Date()
): Promise<AutoCloseResult> {
  const settings = await getOpsSettings(supabase, accountId);
  const { data, error } = await supabase
    .from('conversations')
    .select('id, status, last_message_at, created_at')
    .eq('account_id', accountId)
    .in('status', ['open', 'pending'])
    .order('last_message_at', { ascending: true })
    .limit(AUTO_CLOSE_BATCH_LIMIT);
  if (error) throw new Error(error.message);
  const candidates = (data ?? []) as InactivityCandidate[];
  const ids = selectConversationsToClose(
    candidates,
    settings.auto_close_days,
    now
  );
  if (ids.length === 0) {
    return {
      closed: 0,
      closed_ids: [],
      auto_close_days: settings.auto_close_days,
    };
  }

  const closedAt = now.toISOString();
  const { error: updateError } = await supabase
    .from('conversations')
    .update({ status: 'closed', archived_at: closedAt })
    .eq('account_id', accountId)
    .in('id', ids);
  if (updateError) {
    if (isMissingColumnError(updateError)) {
      // Pre-080: archived_at does not exist yet — close without it.
      const { error: fallbackError } = await supabase
        .from('conversations')
        .update({ status: 'closed' })
        .eq('account_id', accountId)
        .in('id', ids);
      if (fallbackError) throw new Error(fallbackError.message);
    } else {
      throw new Error(updateError.message);
    }
  }
  return {
    closed: ids.length,
    closed_ids: ids,
    auto_close_days: settings.auto_close_days,
  };
}
