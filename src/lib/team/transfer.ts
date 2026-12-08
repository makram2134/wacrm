/**
 * Chat transfer with summary (Phase 5, feature 2).
 *
 * An agent hands a chat to a teammate, with an auto-generated
 * summary attached so the receiver can pick it up cold. The
 * summary is generated with the same one-paragraph summariser the
 * AI summary panel uses (`src/lib/ai/summary.ts`) — grounded only
 * in the conversation, never inventing an order, a payment or a
 * price — and stored on the transfer record, never in the chat.
 *
 * Transfer writes exactly two things:
 *   1. `conversations.assigned_agent_id` (the new owner), and
 *   2. one `chat_transfers` row (from, to, summary, when).
 * It never touches the conversation's messages, the AI toggle, or
 * any other AI state. The summary is for the receiving agent only.
 *
 * Policy mirrors the assign route (`src/lib/inbox/assignment.ts`):
 * owner/admin may transfer anyone's chat; an agent may transfer
 * only a chat they currently own. The target must be an account
 * member, checked against `profiles`.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import type { AiConfig, AiUsage } from '@/lib/ai/types';
import type { ChatMessage } from '@/lib/ai/types';
import { summarizeConversation } from '@/lib/ai/summary';
import { resolveAssignmentResult } from '@/lib/inbox/assignment';
import { isMissingTableError } from '@/lib/sales/db';
import { fetchAllPages } from '@/lib/supabase/paged-query';
import type { AccountRole } from '@/lib/auth/roles';

export interface ChatTransfer {
  id: string;
  account_id: string;
  conversation_id: string;
  from_user_id: string | null;
  to_user_id: string;
  summary: string | null;
  created_at: string;
}

export interface NewTransferInput {
  conversation_id: string;
  to_user_id: string;
  /** Hand-written summary, used as-is when given. */
  summary?: string | null;
  /** Ask the AI to summarise the chat instead. Ignored when `summary` is given. */
  generate_summary?: boolean;
}

export type ValidateTransferInputResult =
  | { ok: true; transfer: NewTransferInput }
  | { ok: false; errors: string[] };

export const MAX_TRANSFER_SUMMARY_LENGTH = 2000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Pure validation for a transfer payload. */
export function validateTransferInput(body: unknown): ValidateTransferInputResult {
  if (!isRecord(body)) {
    return { ok: false, errors: ['transfer must be a JSON object'] };
  }

  const errors: string[] = [];

  const conversationId =
    typeof body.conversation_id === 'string'
      ? body.conversation_id.trim()
      : '';
  if (!conversationId) errors.push('conversation_id is required');

  const toUserId =
    typeof body.to_user_id === 'string' ? body.to_user_id.trim() : '';
  if (!toUserId) errors.push('to_user_id is required');

  const summary =
    typeof body.summary === 'string' && body.summary.trim() !== ''
      ? body.summary.trim()
      : null;
  if (summary !== null && summary.length > MAX_TRANSFER_SUMMARY_LENGTH) {
    errors.push(`summary must be at most ${MAX_TRANSFER_SUMMARY_LENGTH} characters`);
  }

  const generateSummary =
    body.generate_summary === undefined
      ? false
      : body.generate_summary === true;

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    transfer: {
      conversation_id: conversationId,
      to_user_id: toUserId,
      summary,
      generate_summary: generateSummary,
    },
  };
}

/**
 * Whether `actor` may transfer this chat to `toUserId`. Owner/admin
 * may transfer anyone's chat; an agent may transfer only a chat
 * they currently own (transferring someone else's chat, or an
 * unassigned chat they never claimed, is not theirs to hand over).
 * This is `canAssignConversation` with the transfer reading: the
 * agent branch of that policy already requires the target to be
 * the actor for an assign, which is wrong for a transfer — so the
 * agent case is spelled out here instead of reusing it blindly.
 */
export function canTransferConversation(
  role: AccountRole,
  actorUserId: string,
  currentAssigneeId: string | null
): boolean {
  if (role === 'owner' || role === 'admin') return true;
  if (role !== 'agent') return false;
  return currentAssigneeId !== null && currentAssigneeId === actorUserId;
}

export interface TransferResult {
  transfer: ChatTransfer;
  /** The assignee the database actually stored (see below). */
  assignedAgentId: string | null;
  /**
   * True when the DB trigger kept the previous assignee (the target
   * stopped being a member between the check and the write). The
   * transfer record is still written — the handover intent is real —
   * but the caller must know the chat did not move.
   */
  rejected: boolean;
}

/**
 * Generate the one-paragraph handover summary for a transfer,
 * reusing the AI summary panel's summariser. Returns the summary
 * plus provider usage (for the usage log). Throws on provider
 * failure; the route turns that into a 502 and does not transfer.
 */
export async function generateTransferSummary(args: {
  config: AiConfig;
  messages: ChatMessage[];
}): Promise<{ summary: string; usage: AiUsage | null }> {
  return summarizeConversation({
    config: args.config,
    messages: args.messages,
  });
}

/**
 * Execute a transfer: reassign the conversation (only the
 * `assigned_agent_id` column — messages and AI state untouched)
 * and record the transfer with its summary. `currentAssigneeId`
 * is the conversation's assignee right now, used only to resolve
 * whether the DB trigger rejected the write.
 */
export async function executeTransfer(
  db: SupabaseClient,
  accountId: string,
  input: NewTransferInput,
  summary: string | null,
  currentAssigneeId: string | null
): Promise<TransferResult> {
  const { data: updated, error: updateError } = await db
    .from('conversations')
    .update({ assigned_agent_id: input.to_user_id })
    .eq('id', input.conversation_id)
    .eq('account_id', accountId)
    .select('assigned_agent_id')
    .single();
  if (updateError) throw updateError;

  const { assignedAgentId, rejected } = resolveAssignmentResult(
    input.to_user_id,
    (updated as { assigned_agent_id?: string | null } | null)
      ?.assigned_agent_id
  );

  const { data, error } = await db
    .from('chat_transfers')
    .insert({
      account_id: accountId,
      conversation_id: input.conversation_id,
      from_user_id: currentAssigneeId,
      to_user_id: input.to_user_id,
      summary,
    })
    .select(
      'id, account_id, conversation_id, from_user_id, to_user_id, summary, created_at'
    )
    .single();
  if (error) throw error;

  return {
    transfer: data as ChatTransfer,
    assignedAgentId,
    rejected,
  };
}

const TRANSFER_SELECT =
  'id, account_id, conversation_id, from_user_id, to_user_id, summary, created_at';

/**
 * List the account's transfers, newest first; optionally narrowed
 * to one conversation. A missing table reads as an empty list.
 */
export async function listTransfers(
  db: SupabaseClient,
  accountId: string,
  conversationId?: string
): Promise<ChatTransfer[]> {
  try {
    const rows = await fetchAllPages<ChatTransfer>((from, to) => {
      let query = db
        .from('chat_transfers')
        .select(TRANSFER_SELECT)
        .eq('account_id', accountId);
      if (conversationId !== undefined) {
        query = query.eq('conversation_id', conversationId);
      }
      return query.order('created_at', { ascending: false }).range(from, to);
    });
    return rows;
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}
