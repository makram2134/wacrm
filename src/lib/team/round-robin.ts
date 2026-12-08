/**
 * Round-robin assignment (Phase 5, feature 1).
 *
 * New chats auto-assign to team members in rotation — but ONLY
 * chats with no assignee, and ONLY through this module's
 * `autoAssignConversation`. Nothing here touches the webhook
 * dispatch or the AI auto-reply path: routing selects the human
 * owner for an unassigned conversation, exactly like the manual
 * Assign action does, and the existing AI toggle already stands
 * down for assigned chats.
 *
 * Rotation state lives in `round_robin_state` (one row per
 * account): `enabled` toggle, `max_open_chats` cap (shared with
 * workload balancing), and `last_user_id` pointer. Eligible =
 * shift status `available` AND under the open-chat cap. When the
 * rotation pick is at capacity, overflow goes to the
 * least-loaded available agent; when nobody is eligible the chat
 * stays unassigned and the caller gets the reason.
 *
 * Members are consumed in the order `listTeamMembers` returns
 * them (name-ordered), so the rotation is stable across calls.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingTableError } from '@/lib/sales/db';
import { listTeamMembers, type ShiftStatus } from '@/lib/team/shift-status';
import {
  DEFAULT_MAX_OPEN_CHATS,
  getOpenChatCounts,
  pickLeastLoadedAgent,
} from '@/lib/team/workload';

export interface RoutingSettings {
  enabled: boolean;
  max_open_chats: number;
  /** Last agent the rotation handed a chat to (null = start). */
  last_user_id: string | null;
}

export const DEFAULT_ROUTING_SETTINGS: RoutingSettings = {
  enabled: true,
  max_open_chats: DEFAULT_MAX_OPEN_CHATS,
  last_user_id: null,
};

export interface RotationMember {
  user_id: string;
  status: ShiftStatus;
}

export type RotationReason =
  'assigned' | 'no_available_agents' | 'all_at_capacity';

export interface RotationPick {
  userId: string | null;
  reason: RotationReason;
}

/**
 * Pure: pick the next agent in rotation.
 *
 * Walks the member list circularly starting after `pointerUserId`
 * and takes the first available member under the cap. If the walk
 * finds nobody under the cap, falls back to the least-loaded
 * available agent (same result when the rotation order and the
 * load order agree — the fallback only matters when the rotation
 * pick is at capacity but a later member is not, which the walk
 * already covers; it exists so the cap never blocks assignment
 * while any available agent has room).
 */
export function selectNextAgent(
  members: readonly RotationMember[],
  pointerUserId: string | null,
  openCounts: ReadonlyMap<string, number>,
  maxOpenChats: number
): RotationPick {
  const eligible = members.filter((m) => m.status === 'available');
  if (eligible.length === 0) {
    return { userId: null, reason: 'no_available_agents' };
  }
  if (eligible.every((m) => (openCounts.get(m.user_id) ?? 0) >= maxOpenChats)) {
    return { userId: null, reason: 'all_at_capacity' };
  }

  const startIndex =
    pointerUserId === null
      ? 0
      : members.findIndex((m) => m.user_id === pointerUserId) + 1;
  for (let step = 0; step < members.length; step++) {
    const member = members[(startIndex + step) % members.length];
    if (member.status !== 'available') continue;
    if ((openCounts.get(member.user_id) ?? 0) >= maxOpenChats) continue;
    return { userId: member.user_id, reason: 'assigned' };
  }

  // Unreachable when the capacity check above passed, but the
  // least-loaded fallback keeps assignment working if the walk
  // ever disagrees with the check.
  const fallback = pickLeastLoadedAgent(members, openCounts, maxOpenChats);
  return fallback
    ? { userId: fallback, reason: 'assigned' }
    : { userId: null, reason: 'all_at_capacity' };
}

/** Routing settings for the account; defaults before migration. */
export async function getRoutingSettings(
  supabase: SupabaseClient,
  accountId: string
): Promise<RoutingSettings> {
  try {
    const { data, error } = await supabase
      .from('round_robin_state')
      .select('enabled, max_open_chats, last_user_id')
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) throw error;
    if (!data) return { ...DEFAULT_ROUTING_SETTINGS };
    const row = data as {
      enabled?: boolean | null;
      max_open_chats?: number | null;
      last_user_id?: string | null;
    };
    return {
      enabled: row.enabled ?? true,
      max_open_chats:
        typeof row.max_open_chats === 'number' && row.max_open_chats > 0
          ? row.max_open_chats
          : DEFAULT_MAX_OPEN_CHATS,
      last_user_id: row.last_user_id ?? null,
    };
  } catch (error) {
    if (isMissingTableError(error)) return { ...DEFAULT_ROUTING_SETTINGS };
    throw error;
  }
}

/** Patch the account's routing settings (admin-only at the route). */
export async function updateRoutingSettings(
  supabase: SupabaseClient,
  accountId: string,
  patch: Partial<Pick<RoutingSettings, 'enabled' | 'max_open_chats'>>
): Promise<RoutingSettings> {
  const current = await getRoutingSettings(supabase, accountId);
  const next: RoutingSettings = {
    enabled: patch.enabled ?? current.enabled,
    max_open_chats: patch.max_open_chats ?? current.max_open_chats,
    last_user_id: current.last_user_id,
  };
  const { error } = await supabase.from('round_robin_state').upsert(
    {
      account_id: accountId,
      enabled: next.enabled,
      max_open_chats: next.max_open_chats,
      last_user_id: next.last_user_id,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'account_id' }
  );
  if (error) throw new Error(error.message);
  return next;
}

export type AutoAssignReason =
  RotationReason | 'already_assigned' | 'conversation_not_found' | 'disabled';

export interface AutoAssignResult {
  assigned: boolean;
  assigned_agent_id: string | null;
  reason: AutoAssignReason;
}

interface ConversationRow {
  id: string;
  assigned_agent_id: string | null;
}

/**
 * Assign one unassigned conversation via round-robin and advance
 * the pointer. Never reassigns a chat that already has an
 * assignee, and never assigns when routing is disabled. Returns
 * the reason instead of throwing when there is nothing to do.
 */
export async function autoAssignConversation(
  supabase: SupabaseClient,
  accountId: string,
  conversationId: string
): Promise<AutoAssignResult> {
  const { data, error } = await supabase
    .from('conversations')
    .select('id, assigned_agent_id')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const conversation = data as ConversationRow | null;
  if (!conversation) {
    return {
      assigned: false,
      assigned_agent_id: null,
      reason: 'conversation_not_found',
    };
  }
  if (conversation.assigned_agent_id) {
    return {
      assigned: false,
      assigned_agent_id: conversation.assigned_agent_id,
      reason: 'already_assigned',
    };
  }

  const settings = await getRoutingSettings(supabase, accountId);
  if (!settings.enabled) {
    return { assigned: false, assigned_agent_id: null, reason: 'disabled' };
  }

  const [members, openCounts] = await Promise.all([
    listTeamMembers(supabase, accountId),
    getOpenChatCounts(supabase, accountId),
  ]);
  const pick = selectNextAgent(
    members,
    settings.last_user_id,
    openCounts,
    settings.max_open_chats
  );
  if (!pick.userId) {
    return { assigned: false, assigned_agent_id: null, reason: pick.reason };
  }

  const { data: updated, error: updateError } = await supabase
    .from('conversations')
    .update({ assigned_agent_id: pick.userId })
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .is('assigned_agent_id', null)
    .select('id');
  if (updateError) throw new Error(updateError.message);
  if (!updated || updated.length === 0) {
    // Lost a race: another assign landed between the load and the
    // guarded update. Report as already assigned, not as a success.
    return {
      assigned: false,
      assigned_agent_id: null,
      reason: 'already_assigned',
    };
  }

  // Advance the pointer (best-effort: the assignment already
  // landed, so a pointer write failure must not fail the call).
  try {
    await supabase.from('round_robin_state').upsert(
      {
        account_id: accountId,
        enabled: settings.enabled,
        max_open_chats: settings.max_open_chats,
        last_user_id: pick.userId,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'account_id' }
    );
  } catch {
    // Pointer is advisory — the next pick re-derives from the
    // stored pointer and stays correct, just possibly repeats.
  }

  return {
    assigned: true,
    assigned_agent_id: pick.userId,
    reason: 'assigned',
  };
}
