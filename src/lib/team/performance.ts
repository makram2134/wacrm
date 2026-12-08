/**
 * Agent performance (Phase 5, feature 4).
 *
 * Per-agent stats computed from data that already exists — no new
 * event table, no counters to keep in sync:
 *
 *   - replies sent: messages with sender_type 'agent' and
 *     sender_id = the agent, in the window;
 *   - orders created: orders with user_id = the agent, in the
 *     window;
 *   - average first-response time: for each conversation, the gap
 *     between its first customer message in the window and the
 *     first agent/bot reply after it, attributed to the replier;
 *     averaged per agent in minutes (null when the agent never
 *     first-replied in the window).
 *
 * "First response" is measured in-window only: a chat whose first
 * customer message predates the window contributes nothing, so
 * the number is a clean window stat rather than a mix of old
 * chats. Bot replies count as first responses too (the AI answers
 * first on unassigned chats) and are attributed to the agent the
 * chat is assigned to at query time when the bot has no sender;
 * a bot reply with no assignee is unattributed.
 *
 * The window defaults to 30 days (query param `days`, 1–90).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { fetchAllInChunks, fetchAllPages } from '@/lib/supabase/paged-query';
import { listTeamMembers } from '@/lib/team/shift-status';

export const DEFAULT_PERFORMANCE_DAYS = 30;
export const MIN_PERFORMANCE_DAYS = 1;
export const MAX_PERFORMANCE_DAYS = 90;

export function clampPerformanceDays(value: unknown): number {
  const days =
    typeof value === 'number' && Number.isFinite(value)
      ? Math.floor(value)
      : DEFAULT_PERFORMANCE_DAYS;
  return Math.min(MAX_PERFORMANCE_DAYS, Math.max(MIN_PERFORMANCE_DAYS, days));
}

export interface PerformanceMessageRow {
  conversation_id: string;
  sender_type: string;
  sender_id: string | null;
  created_at: string;
}

export interface PerformanceOrderRow {
  user_id: string | null;
}

export interface AgentPerformance {
  user_id: string;
  full_name: string | null;
  replies_sent: number;
  orders_created: number;
  /** First responses the agent made in the window. */
  first_responses: number;
  /** Mean minutes from first customer message to first reply. */
  avg_first_response_minutes: number | null;
}

function minutesBetween(fromIso: string, toIso: string): number | null {
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  if (Number.isNaN(from) || Number.isNaN(to) || to < from) return null;
  return (to - from) / 60000;
}

/**
 * Pure: per-agent stats from message + order rows. `members`
 * decides which agents appear (every member appears, even with
 * zeros) and in what order. `assigneeByConversation` attributes
 * bot first-replies to the chat's current assignee.
 */
export function computeAgentStats(
  members: readonly { user_id: string; full_name: string | null }[],
  messages: readonly PerformanceMessageRow[],
  orders: readonly PerformanceOrderRow[],
  assigneeByConversation: ReadonlyMap<string, string>
): AgentPerformance[] {
  const stats = new Map<string, AgentPerformance>();
  for (const member of members) {
    stats.set(member.user_id, {
      user_id: member.user_id,
      full_name: member.full_name,
      replies_sent: 0,
      orders_created: 0,
      first_responses: 0,
      avg_first_response_minutes: null,
    });
  }

  for (const order of orders) {
    if (!order.user_id) continue;
    const row = stats.get(order.user_id);
    if (row) row.orders_created += 1;
  }

  // First customer message per conversation, then the first
  // agent/bot reply after it.
  const firstCustomerAt = new Map<string, string>();
  const sorted = [...messages].sort((a, b) =>
    a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0
  );
  for (const message of sorted) {
    if (message.sender_type !== 'customer') continue;
    if (!firstCustomerAt.has(message.conversation_id)) {
      firstCustomerAt.set(message.conversation_id, message.created_at);
    }
  }
  const firstResponseMs = new Map<string, number[]>();
  const replied = new Set<string>();
  for (const message of sorted) {
    const customerAt = firstCustomerAt.get(message.conversation_id);
    if (!customerAt || replied.has(message.conversation_id)) continue;
    if (message.sender_type !== 'agent' && message.sender_type !== 'bot') {
      continue;
    }
    const gap = minutesBetween(customerAt, message.created_at);
    if (gap === null) continue;
    const agentId =
      message.sender_type === 'agent' && message.sender_id
        ? message.sender_id
        : (assigneeByConversation.get(message.conversation_id) ?? null);
    if (!agentId) continue;
    replied.add(message.conversation_id);
    const list = firstResponseMs.get(agentId) ?? [];
    list.push(gap);
    firstResponseMs.set(agentId, list);
  }

  for (const message of messages) {
    if (message.sender_type !== 'agent' || !message.sender_id) continue;
    const row = stats.get(message.sender_id);
    if (row) row.replies_sent += 1;
  }

  for (const [agentId, gaps] of firstResponseMs) {
    const row = stats.get(agentId);
    if (!row) continue;
    row.first_responses = gaps.length;
    row.avg_first_response_minutes =
      gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length;
  }

  return [...stats.values()];
}

/** Per-agent performance for the window ending now. */
export async function getAgentPerformance(
  supabase: SupabaseClient,
  accountId: string,
  days: number
): Promise<{ days: number; agents: AgentPerformance[] }> {
  const clampedDays = clampPerformanceDays(days);
  const since = new Date(
    Date.now() - clampedDays * 24 * 60 * 60 * 1000
  ).toISOString();

  const members = await listTeamMembers(supabase, accountId);

  const conversations = await fetchAllPages<{
    id: string;
    assigned_agent_id: string | null;
  }>((from, to) =>
    supabase
      .from('conversations')
      .select('id, assigned_agent_id')
      .eq('account_id', accountId)
      .range(from, to)
  );
  const assigneeByConversation = new Map<string, string>();
  for (const conv of conversations) {
    if (conv.assigned_agent_id) {
      assigneeByConversation.set(conv.id, conv.assigned_agent_id);
    }
  }
  const conversationIds = conversations.map((c) => c.id);

  let messages: PerformanceMessageRow[] = [];
  if (conversationIds.length > 0) {
    // Chunked by conversation id: a single `.in(...)` list would
    // blow up the request URL on accounts with many chats.
    messages = await fetchAllInChunks<PerformanceMessageRow, string>(
      conversationIds,
      (ids, from, to) =>
        supabase
          .from('messages')
          .select('conversation_id, sender_type, sender_id, created_at')
          .in('conversation_id', ids)
          .gte('created_at', since)
          .order('created_at', { ascending: true })
          .range(from, to)
    );
  }

  const orders = await fetchAllPages<PerformanceOrderRow>((from, to) =>
    supabase
      .from('orders')
      .select('user_id')
      .eq('account_id', accountId)
      .gte('created_at', since)
      .range(from, to)
  );

  return {
    days: clampedDays,
    agents: computeAgentStats(
      members,
      messages,
      orders,
      assigneeByConversation
    ),
  };
}
