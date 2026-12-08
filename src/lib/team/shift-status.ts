/**
 * Agent shift status (Phase 5, feature 2).
 *
 * An agent sets their own shift status — available / busy /
 * offline — and round-robin routing only sends new chats to
 * available agents. A member with no `agent_shifts` row is treated
 * as available, so routing keeps working for accounts that never
 * touched shifts (the row is only written once someone changes
 * their status).
 *
 * Policy: a member changes only their own status; owner/admin may
 * change anyone's (`canChangeShift`). No email, no notification —
 * the status is in-app only.
 *
 * Missing-table behaviour: the `agent_shifts` table lands with the
 * Phase 5 migration. Before it lands, every member reads as
 * available and a status write surfaces a 500 (the route reports
 * "shift status is not available yet") instead of silently
 * dropping the change.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { canManageMembers, type AccountRole } from '@/lib/auth/roles';
import { isMissingTableError } from '@/lib/sales/db';

export type ShiftStatus = 'available' | 'busy' | 'offline';

export const SHIFT_STATUSES: readonly ShiftStatus[] = [
  'available',
  'busy',
  'offline',
] as const;

/** Status assumed for a member with no `agent_shifts` row. */
export const DEFAULT_SHIFT_STATUS: ShiftStatus = 'available';

export function isShiftStatus(value: unknown): value is ShiftStatus {
  return (
    typeof value === 'string' &&
    (SHIFT_STATUSES as readonly string[]).includes(value)
  );
}

export interface TeamMember {
  user_id: string;
  full_name: string | null;
  email: string | null;
  account_role: AccountRole | null;
  status: ShiftStatus;
  /** True when the member has an explicit `agent_shifts` row. */
  has_explicit_status: boolean;
}

/**
 * Whether `actor` may set `targetUserId`'s shift status.
 * Own status: anyone agent+. Anyone else's: owner/admin only.
 */
export function canChangeShift(
  role: AccountRole,
  actorUserId: string,
  targetUserId: string
): boolean {
  if (targetUserId === actorUserId) return role !== 'viewer';
  return canManageMembers(role);
}

interface ProfileRow {
  user_id: string;
  full_name?: string | null;
  email?: string | null;
  account_role?: string | null;
}

interface ShiftRow {
  user_id: string;
  status: string;
}

/**
 * Every member of the account with their current shift status,
 * ordered by name. Members without a shift row read as available.
 */
export async function listTeamMembers(
  supabase: SupabaseClient,
  accountId: string
): Promise<TeamMember[]> {
  const { data: profiles, error: profileError } = await supabase
    .from('profiles')
    .select('user_id, full_name, email, account_role')
    .eq('account_id', accountId)
    .order('full_name', { ascending: true });
  if (profileError) throw new Error(profileError.message);
  const rows = (profiles ?? []) as ProfileRow[];

  const shiftByUser = new Map<string, ShiftStatus>();
  try {
    const { data: shifts, error: shiftError } = await supabase
      .from('agent_shifts')
      .select('user_id, status')
      .eq('account_id', accountId);
    if (shiftError) throw shiftError;
    for (const row of (shifts ?? []) as ShiftRow[]) {
      if (isShiftStatus(row.status)) shiftByUser.set(row.user_id, row.status);
    }
  } catch (error) {
    // Pre-migration: no agent_shifts table yet — everyone is
    // available. Any other error is real and must surface.
    if (!isMissingTableError(error)) throw error;
  }

  return rows.map((row) => {
    const status = shiftByUser.get(row.user_id);
    return {
      user_id: row.user_id,
      full_name: row.full_name ?? null,
      email: row.email ?? null,
      account_role: isAccountRoleValue(row.account_role)
        ? row.account_role
        : null,
      status: status ?? DEFAULT_SHIFT_STATUS,
      has_explicit_status: status !== undefined,
    };
  });
}

function isAccountRoleValue(value: unknown): value is AccountRole {
  return (
    typeof value === 'string' &&
    ['owner', 'admin', 'agent', 'viewer'].includes(value)
  );
}

/** Upsert one member's shift status. Throws on a missing table. */
export async function setShiftStatus(
  supabase: SupabaseClient,
  accountId: string,
  userId: string,
  status: ShiftStatus
): Promise<void> {
  const { error } = await supabase.from('agent_shifts').upsert(
    {
      account_id: accountId,
      user_id: userId,
      status,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'account_id,user_id' }
  );
  if (error) throw new Error(error.message);
}
