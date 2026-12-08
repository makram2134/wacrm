import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  getTicket,
  isTicketStatus,
  updateTicketStatus,
} from '@/lib/experience/tickets';
import { emitOpsEvent } from '@/lib/ops/outbound-events';

/**
 * GET /api/experience/tickets/[id] — one ticket, scoped to the
 * account. 404 when absent (or when the table is missing).
 *
 * PATCH /api/experience/tickets/[id] — change status.
 * Body: { status: 'open' | 'in_progress' | 'resolved' }.
 * Resolving stamps resolved_at; reopening clears it.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const ticket = await getTicket(supabase, accountId, id);
    if (!ticket) {
      return NextResponse.json({ error: 'ticket not found' }, { status: 404 });
    }
    return NextResponse.json({ ticket });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const body = await request.json().catch(() => null);
    const status =
      body && typeof body === 'object'
        ? (body as { status?: unknown }).status
        : undefined;
    if (!isTicketStatus(status)) {
      return NextResponse.json(
        { error: 'status must be open, in_progress or resolved' },
        { status: 400 }
      );
    }

    const ticket = await updateTicketStatus(supabase, accountId, id, status);
    if (!ticket) {
      return NextResponse.json({ error: 'ticket not found' }, { status: 404 });
    }

    // Outbound webhooks (Phase 6, feature 14): a resolved ticket
    // emits ticket.resolved. Best-effort — a delivery failure is
    // logged, never blocks the status change.
    if (status === 'resolved') {
      try {
        await emitOpsEvent(supabase, accountId, 'ticket.resolved', {
          ticket_id: ticket.id,
          status: 'resolved',
        });
      } catch (err) {
        console.error(
          '[tickets] ops webhook emit failed (ticket kept):',
          err
        );
      }
    }
    return NextResponse.json({ ticket });
  } catch (error) {
    return toErrorResponse(error);
  }
}
