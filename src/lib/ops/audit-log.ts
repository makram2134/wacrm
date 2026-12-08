/**
 * Audit log (Phase 6, feature 4).
 *
 * Append-only record of who did what (admin actions) with
 * timestamps, viewable in-app at /ops/audit-log.
 *
 * Append-only is enforced two ways: the `audit_log` table has
 * NO update/delete RLS policies (migration 080), and `logAudit`
 * only ever INSERTs. Logging must never break the action it
 * records, so `logAudit` never throws — it reports `{ ok: false }`
 * and lets the caller continue.
 *
 * Actions are free-form strings; the known ones are listed in
 * `AUDIT_ACTIONS` for the UI. New call sites add their action
 * string here when they start logging.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

/** Known audit actions (the log itself accepts any string). */
export const AUDIT_ACTIONS = [
  'refund.decided',
  'approval.decided',
  'business-hours.updated',
  'auto-close.run',
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number] | (string & {});

export interface LogAuditInput {
  accountId: string;
  /** auth.uid() of the actor; null for cron/system actions. */
  actorId: string | null;
  action: AuditAction;
  /** e.g. 'refund', 'approval_request'. */
  entityType?: string | null;
  entityId?: string | null;
  /** Small JSON detail, e.g. { status: 'approved' }. Never PII-heavy. */
  details?: Record<string, unknown>;
}

export interface AuditLogEntry {
  id: string;
  account_id: string;
  actor_id: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  details: Record<string, unknown>;
  created_at: string;
}

/**
 * Append one audit row. Never throws — a failed insert is
 * reported, not raised, so the recorded action still succeeds.
 */
export async function logAudit(
  supabase: SupabaseClient,
  input: LogAuditInput
): Promise<{ ok: boolean; id: string | null }> {
  try {
    const { data, error } = await supabase
      .from('audit_log')
      .insert({
        account_id: input.accountId,
        actor_id: input.actorId,
        action: input.action,
        entity_type: input.entityType ?? null,
        entity_id: input.entityId ?? null,
        details: input.details ?? {},
      })
      .select('id')
      .maybeSingle();
    if (error) throw error;
    const row = data as { id?: string } | null;
    return { ok: true, id: row?.id ?? null };
  } catch (error) {
    console.error('[audit-log] insert failed:', error);
    return { ok: false, id: null };
  }
}

export interface ListAuditLogOptions {
  /** Default 50, clamped to 1–100. */
  limit?: number;
  /** ISO timestamp cursor: only rows created before this. */
  before?: string;
}

/** Newest-first audit entries for the account. */
export async function listAuditLog(
  supabase: SupabaseClient,
  accountId: string,
  options: ListAuditLogOptions = {}
): Promise<AuditLogEntry[]> {
  const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 50)));
  let query = supabase
    .from('audit_log')
    .select(
      'id, account_id, actor_id, action, entity_type, entity_id, details, created_at'
    )
    .eq('account_id', accountId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);
  if (options.before) {
    query = query.lt('created_at', options.before);
  }
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return (data ?? []) as AuditLogEntry[];
}
