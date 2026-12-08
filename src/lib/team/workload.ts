/**
 * Workload balancing (Phase 5, feature 3).
 *
 * Cap open chats per agent (admin-configurable, default 10). A
 * conversation counts as "open" while its status is `open` or
 * `pending`; closed chats don't count. Round-robin never assigns
 * past the cap — overflow routes to the least-loaded available
 * agent instead (see `round-robin.ts`, which calls
 * `pickLeastLoadedAgent` when the rotation pick is at capacity).
 *
 * The cap lives on the `round_robin_state` row (one per account),
 * next to the routing toggle and pointer — one settings row for
 * all of routing, so the hub edits a single place.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { fetchAllPages } from '@/lib/supabase/paged-query';
import {
  listTeamMembers,
  type ShiftStatus,
  type TeamMember,
} from '@/lib/team/shift-status';

/** Default cap: open chats per agent before overflow kicks in. */
export const DEFAULT_MAX_OPEN_CHATS = 10;

/** Hard bounds for the admin-configurable cap. */
export const MIN_MAX_OPEN_CHATS = 1;
export const MAX_MAX_OPEN_CHATS = 100;

/** Conversation statuses that count toward an agent's workload. */
export const OPEN_CONVERSATION_STATUSES: readonly string[] = [
  'open',
  'pending',
] as const;

export function isValidMaxOpenChats(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_MAX_OPEN_CHATS &&
    value <= MAX_MAX_OPEN_CHATS
  );
}

export interface OpenChatRow {
  assigned_agent_id: string | null;
  status: string;
}

/**
 * Pure: open-chat counts per assignee, from conversation rows.
 * Unassigned and closed chats are ignored.
 */
export function countOpenChatsByAgent(
  rows: readonly OpenChatRow[]
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (!row.assigned_agent_id) continue;
    if (
      !(OPEN_CONVERSATION_STATUSES as readonly string[]).includes(row.status)
    ) {
      continue;
    }
    counts.set(
      row.assigned_agent_id,
      (counts.get(row.assigned_agent_id) ?? 0) + 1
    );
  }
  return counts;
}

export interface WorkloadCandidate {
  user_id: string;
  status: ShiftStatus;
}

/**
 * Pure: the least-loaded available agent under the cap.
 * Ties break by list order (the members list is name-ordered, so
 * the choice is stable). Returns null when nobody is eligible —
 * every available agent is at capacity, or nobody is available.
 */
export function pickLeastLoadedAgent(
  members: readonly WorkloadCandidate[],
  openCounts: ReadonlyMap<string, number>,
  maxOpenChats: number
): string | null {
  let best: string | null = null;
  let bestLoad = Infinity;
  for (const member of members) {
    if (member.status !== 'available') continue;
    const load = openCounts.get(member.user_id) ?? 0;
    if (load >= maxOpenChats) continue;
    if (load < bestLoad) {
      best = member.user_id;
      bestLoad = load;
    }
  }
  return best;
}

/** Open-chat counts per assignee for the whole account. */
export async function getOpenChatCounts(
  supabase: SupabaseClient,
  accountId: string
): Promise<Map<string, number>> {
  const rows = await fetchAllPages<OpenChatRow>((from, to) =>
    supabase
      .from('conversations')
      .select('assigned_agent_id, status')
      .eq('account_id', accountId)
      .not('assigned_agent_id', 'is', null)
      .range(from, to)
  );
  return countOpenChatsByAgent(rows);
}

export interface MemberWorkload extends TeamMember {
  open_chats: number;
  at_capacity: boolean;
}

export interface WorkloadSummary {
  max_open_chats: number;
  members: MemberWorkload[];
}

/** Per-member workload for the Team hub: status + open chats. */
export async function getWorkload(
  supabase: SupabaseClient,
  accountId: string,
  maxOpenChats: number
): Promise<WorkloadSummary> {
  const [members, counts] = await Promise.all([
    listTeamMembers(supabase, accountId),
    getOpenChatCounts(supabase, accountId),
  ]);
  return {
    max_open_chats: maxOpenChats,
    members: members.map((member) => {
      const openChats = counts.get(member.user_id) ?? 0;
      return {
        ...member,
        open_chats: openChats,
        at_capacity: openChats >= maxOpenChats,
      };
    }),
  };
}
