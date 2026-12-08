import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  createTicket,
  isTicketStatus,
  listTickets,
  validateTicketInput,
} from '@/lib/experience/tickets';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/experience/tickets — list the account's support
 * tickets, newest first. Optional ?status=open|in_progress|
 * resolved filter. A missing table (Phase 4 migration not
 * applied) reads as an empty list, never a 500.
 *
 * POST /api/experience/tickets — create a ticket (agent only
 * in practice; requireRole('agent') is the floor).
 * Body: { contact_id, conversation_id?, title }.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const statusParam = new URL(request.url).searchParams.get('status');
    const status =
      statusParam !== null && isTicketStatus(statusParam)
        ? statusParam
        : undefined;
    if (statusParam !== null && status === undefined) {
      return NextResponse.json(
        { error: 'status must be open, in_progress or resolved' },
        { status: 400 }
      );
    }

    const tickets = await listTickets(supabase, accountId, status);
    return NextResponse.json({ tickets });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    const validated = validateTicketInput(body);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 }
      );
    }

    const ticket = await createTicket(supabase, accountId, validated.ticket);
    return NextResponse.json({ ticket }, { status: 201 });
  } catch (error) {
    if (isMissingTableError(error)) {
      return NextResponse.json(
        { error: 'support tickets are not available yet' },
        { status: 500 }
      );
    }
    return toErrorResponse(error);
  }
}
