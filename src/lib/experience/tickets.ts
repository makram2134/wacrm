/**
 * Support tickets (Phase 4, feature 3).
 *
 * A complaint becomes a ticket: open -> in_progress -> resolved
 * (or back to open on reopen). Tickets are listed on the Tickets
 * page and created from a message via the inbox "Create ticket"
 * action (which passes contact_id / conversation_id through).
 *
 * Missing-table behaviour: the `support_tickets` table lands with
 * the Phase 4 migration. A missing table reads as an empty list,
 * never a 500 — the same graceful-degradation pattern as the
 * marketing segments routes.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingTableError } from '@/lib/sales/db';
import { fetchAllPages } from '@/lib/supabase/paged-query';

export type TicketStatus = 'open' | 'in_progress' | 'resolved';

export const TICKET_STATUSES: readonly TicketStatus[] = [
  'open',
  'in_progress',
  'resolved',
] as const;

export function isTicketStatus(value: unknown): value is TicketStatus {
  return (
    typeof value === 'string' &&
    (TICKET_STATUSES as readonly string[]).includes(value)
  );
}

export interface SupportTicket {
  id: string;
  account_id: string;
  contact_id: string;
  conversation_id: string | null;
  title: string;
  status: TicketStatus;
  created_at: string;
  resolved_at: string | null;
  /** Embedded by list/detail queries. */
  contact?: {
    id: string;
    name?: string | null;
    phone: string;
  } | null;
}

export interface NewTicketInput {
  contact_id: string;
  conversation_id?: string | null;
  title: string;
}

export type ValidateTicketInputResult =
  { ok: true; ticket: NewTicketInput } | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Pure validation for a ticket-create payload. Accepts unknown JSON
 * (what the API route parsed) and returns the typed input or the
 * list of problems.
 */
export function validateTicketInput(body: unknown): ValidateTicketInputResult {
  if (!isRecord(body)) {
    return { ok: false, errors: ['ticket must be a JSON object'] };
  }

  const errors: string[] = [];

  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title) errors.push('title is required');

  const contactId =
    typeof body.contact_id === 'string' ? body.contact_id.trim() : '';
  if (!contactId) errors.push('contact_id is required');

  const conversationId =
    typeof body.conversation_id === 'string' &&
    body.conversation_id.trim() !== ''
      ? body.conversation_id.trim()
      : null;

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    ticket: { contact_id: contactId, conversation_id: conversationId, title },
  };
}

const TICKET_SELECT = '*, contact:contacts(id, name, phone)';

/**
 * List the account's tickets, newest first. An optional status
 * filter narrows the list. A missing table reads as an empty
 * list, never a throw.
 */
export async function listTickets(
  db: SupabaseClient,
  accountId: string,
  status?: TicketStatus
): Promise<SupportTicket[]> {
  try {
    const rows = await fetchAllPages<SupportTicket>((from, to) => {
      let query = db
        .from('support_tickets')
        .select(TICKET_SELECT)
        .eq('account_id', accountId);
      if (status !== undefined) query = query.eq('status', status);
      return query.order('created_at', { ascending: false }).range(from, to);
    });
    return rows;
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

/** Create a ticket (status starts `open`). */
export async function createTicket(
  db: SupabaseClient,
  accountId: string,
  input: NewTicketInput
): Promise<SupportTicket> {
  const { data, error } = await db
    .from('support_tickets')
    .insert({
      account_id: accountId,
      contact_id: input.contact_id,
      conversation_id: input.conversation_id ?? null,
      title: input.title,
      status: 'open',
    })
    .select(TICKET_SELECT)
    .single();

  if (error) throw new Error(error.message);
  return data as SupportTicket;
}

/** One ticket, scoped to the account. Null when absent (or when the table is missing). */
export async function getTicket(
  db: SupabaseClient,
  accountId: string,
  id: string
): Promise<SupportTicket | null> {
  try {
    const { data, error } = await db
      .from('support_tickets')
      .select(TICKET_SELECT)
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (error) throw new Error(error.message);
    return (data as SupportTicket | null) ?? null;
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
}

/**
 * Move a ticket to a new status. Resolving stamps `resolved_at`;
 * reopening (or moving back to in_progress) clears it. Returns
 * the updated row, or null when the ticket does not exist.
 */
export async function updateTicketStatus(
  db: SupabaseClient,
  accountId: string,
  id: string,
  status: TicketStatus,
  now: Date = new Date()
): Promise<SupportTicket | null> {
  const { data, error } = await db
    .from('support_tickets')
    .update({
      status,
      resolved_at: status === 'resolved' ? now.toISOString() : null,
    })
    .eq('id', id)
    .eq('account_id', accountId)
    .select(TICKET_SELECT)
    .single();

  if (error) {
    // PGRST116 = no rows matched the id/account scope.
    if ((error as { code?: string }).code === 'PGRST116') return null;
    throw new Error(error.message);
  }
  return data as SupportTicket;
}
