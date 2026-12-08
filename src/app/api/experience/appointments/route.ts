import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import {
  isUpcomingAppointment,
  isValidAppointmentStatus,
  validateAppointmentInput,
} from '@/lib/experience/appointments';

/**
 * GET /api/experience/appointments — list the account's
 * appointments, soonest first. Query: ?status=booked|completed|
 * cancelled ?contact_id=<uuid> ?upcoming=true ?limit=<n>.
 * A missing table (migration not applied) reads as an empty
 * list, never a 500.
 *
 * POST /api/experience/appointments — book an appointment.
 * Body: { contact_id, scheduled_at (ISO, must be future),
 * purpose? }. The contact must belong to this account.
 */
const APPOINTMENT_SELECT =
  '*, contact:contacts(id, name, phone)';

export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const url = new URL(request.url);
    const status = url.searchParams.get('status');
    const contactId = url.searchParams.get('contact_id');
    const upcoming = url.searchParams.get('upcoming') === 'true';
    const limit = Math.min(
      Math.max(Number.parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 1),
      200,
    );

    if (status !== null && !isValidAppointmentStatus(status)) {
      return NextResponse.json(
        { error: 'invalid status filter' },
        { status: 400 },
      );
    }

    let query = supabase
      .from('appointments')
      .select(APPOINTMENT_SELECT)
      .eq('account_id', accountId)
      .order('scheduled_at', { ascending: true })
      .limit(limit);
    if (status) query = query.eq('status', status);
    if (contactId) query = query.eq('contact_id', contactId);
    if (upcoming) {
      query = query
        .eq('status', 'booked')
        .gte('scheduled_at', new Date().toISOString());
    }

    const { data, error } = await query;
    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ appointments: [] });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const appointments = (data ?? []).filter((row) =>
      upcoming
        ? isUpcomingAppointment(
            row as { status: 'booked'; scheduled_at: string },
          )
        : true,
    );
    return NextResponse.json({ appointments });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'body must be a JSON object' },
        { status: 400 },
      );
    }

    const validated = validateAppointmentInput(body);
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 });
    }

    // Contact must belong to this account.
    const { data: contact, error: contactError } = await supabase
      .from('contacts')
      .select('id')
      .eq('id', validated.contactId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (contactError || !contact) {
      return NextResponse.json(
        { error: 'contact not found' },
        { status: 404 },
      );
    }

    const { data, error } = await supabase
      .from('appointments')
      .insert({
        account_id: accountId,
        contact_id: validated.contactId,
        scheduled_at: validated.scheduledAt.toISOString(),
        purpose: validated.purpose,
        status: 'booked',
      })
      .select(APPOINTMENT_SELECT)
      .single();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'appointments are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ appointment: data }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
