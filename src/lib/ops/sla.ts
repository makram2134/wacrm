/**
 * SLA timers (Phase 6, feature 3).
 *
 * First-response time targets per chat, with breach alerts
 * in-app when missed. The target lives in ops_settings
 * (`first_response_minutes`, default 60).
 *
 * Measurement: for each open/pending chat, walk its messages
 * in time order. The first customer message that has no
 * agent/bot reply after it starts an unanswered run; the run
 * ends at the first reply, or is still open at `now`. A run
 * longer than the target is a breach — `waiting` when no reply
 * has come yet, `answered_late` when the reply arrived after
 * the target. One row per conversation (the worst run wins);
 * the dashboard card lists the worst first.
 *
 * Read-only: this never writes, never sends, never changes any
 * chat state. It only reports.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { getOpsSettings } from '@/lib/ops/business-hours';

/** Max open chats scanned per breach-list call. */
export const SLA_SCAN_LIMIT = 200;
/** Max messages pulled across those chats per call. */
export const SLA_MESSAGE_LIMIT = 5000;

export interface SlaConversationInput {
  id: string;
  contact_id: string | null;
  contact_name: string | null;
  status: string;
  created_at: string;
}

export interface SlaMessageInput {
  conversation_id: string;
  sender_type: 'customer' | 'agent' | 'bot';
  created_at: string;
}

export interface SlaBreach {
  conversation_id: string;
  contact_id: string | null;
  contact_name: string | null;
  first_customer_message_at: string;
  /** Null while still waiting for a first response. */
  first_response_at: string | null;
  waited_minutes: number;
  target_minutes: number;
  /** 'waiting' = still no reply; 'answered_late' = reply came after the target. */
  state: 'waiting' | 'answered_late';
}

function toMs(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Pure: evaluate first-response SLA over loaded conversations
 * and their messages. Returns breaches only, worst first.
 */
export function evaluateSla(
  conversations: readonly SlaConversationInput[],
  messages: readonly SlaMessageInput[],
  targetMinutes: number,
  now: Date = new Date()
): SlaBreach[] {
  const byConversation = new Map<string, SlaMessageInput[]>();
  for (const message of messages) {
    const list = byConversation.get(message.conversation_id) ?? [];
    list.push(message);
    byConversation.set(message.conversation_id, list);
  }

  const breaches: SlaBreach[] = [];
  for (const conversation of conversations) {
    if (conversation.status !== 'open' && conversation.status !== 'pending') {
      continue;
    }
    const ordered = (byConversation.get(conversation.id) ?? [])
      .map((m) => ({ ...m, ms: toMs(m.created_at) }))
      .filter((m) => m.ms !== null)
      .sort((a, b) => (a.ms as number) - (b.ms as number));

    // Worst breach in this conversation (one row per chat).
    let worst: SlaBreach | null = null;
    let pendingCustomerAt: number | null = null;
    let pendingCustomerIso: string | null = null;
    const consider = (
      firstAt: number,
      firstIso: string,
      responseAt: number | null
    ) => {
      const waited = Math.round(
        ((responseAt ?? now.getTime()) - firstAt) / 60000
      );
      if (waited <= targetMinutes) return;
      const candidate: SlaBreach = {
        conversation_id: conversation.id,
        contact_id: conversation.contact_id,
        contact_name: conversation.contact_name,
        first_customer_message_at: firstIso,
        first_response_at:
          responseAt === null ? null : new Date(responseAt).toISOString(),
        waited_minutes: waited,
        target_minutes: targetMinutes,
        state: responseAt === null ? 'waiting' : 'answered_late',
      };
      if (!worst || candidate.waited_minutes > worst.waited_minutes) {
        worst = candidate;
      }
    };

    for (const message of ordered) {
      if (message.sender_type === 'customer') {
        if (pendingCustomerAt === null) {
          pendingCustomerAt = message.ms as number;
          pendingCustomerIso = message.created_at;
        }
      } else if (pendingCustomerAt !== null) {
        consider(
          pendingCustomerAt,
          pendingCustomerIso as string,
          message.ms as number
        );
        pendingCustomerAt = null;
        pendingCustomerIso = null;
      }
    }
    if (pendingCustomerAt !== null) {
      consider(pendingCustomerAt, pendingCustomerIso as string, null);
    }
    if (worst) breaches.push(worst);
  }

  breaches.sort((a, b) => b.waited_minutes - a.waited_minutes);
  return breaches;
}

export interface SlaSummary {
  target_minutes: number;
  breaches: SlaBreach[];
}

/** Breach list for the account's open chats (read-only). */
export async function getSlaBreaches(
  supabase: SupabaseClient,
  accountId: string,
  now: Date = new Date()
): Promise<SlaSummary> {
  const settings = await getOpsSettings(supabase, accountId);
  const { data, error } = await supabase
    .from('conversations')
    .select('id, contact_id, status, created_at, contacts(name)')
    .eq('account_id', accountId)
    .in('status', ['open', 'pending'])
    .order('last_message_at', { ascending: true })
    .limit(SLA_SCAN_LIMIT);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as Array<Record<string, unknown>>;
  const conversations: SlaConversationInput[] = rows.map((row) => {
    const contact = row.contacts as
      { name?: string | null } | Array<{ name?: string | null }> | null;
    const contactName = Array.isArray(contact)
      ? (contact[0]?.name ?? null)
      : (contact?.name ?? null);
    return {
      id: row.id as string,
      contact_id: (row.contact_id as string | null) ?? null,
      contact_name: contactName,
      status: row.status as string,
      created_at: row.created_at as string,
    };
  });
  if (conversations.length === 0) {
    return { target_minutes: settings.first_response_minutes, breaches: [] };
  }
  const ids = conversations.map((c) => c.id);
  const { data: messageRows, error: messagesError } = await supabase
    .from('messages')
    .select('conversation_id, sender_type, created_at')
    .in('conversation_id', ids)
    .order('created_at', { ascending: true })
    .limit(SLA_MESSAGE_LIMIT);
  if (messagesError) throw new Error(messagesError.message);
  const messages = (messageRows ?? []) as SlaMessageInput[];
  return {
    target_minutes: settings.first_response_minutes,
    breaches: evaluateSla(
      conversations,
      messages,
      settings.first_response_minutes,
      now
    ),
  };
}
