import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import {
  canTransitionAppointment,
  isValidAppointmentStatus,
  validateAppointmentInput,
  type AppointmentStatus,
} from '@/lib/experience/appointments';

/**
 * GET /api/experience/appointments/[id] — one appointment.
 *
 * PATCH /api/experience/appointments/[id] — reschedule / rename /
 * complete / cancel. Body: { scheduled_at?, purpose?, status? }.
 * `status` moves only booked → completed | cancelled (terminal
 * states never reopen — book a new appointment instead). A
 * rescheduled time must be in the future. Cancelling is a PATCH
 * with { status: 'cancelled' }.
 */
const APPOINTMENT_SELECT = '*, contact:contacts(id, name, phone)';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const { data, error } = await supabase
      .from('appointments')
      .select(APPOINTMENT_SELECT)
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'appointments are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json(
        { error: 'appointment not found' },
        { status: 404 },
      );
    }
    return NextResponse.json({ appointment: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'body must be a JSON object' },
        { status: 400 },
      );
    }

    const { data: current, error: readError } = await supabase
      .from('appointments')
      .select('id, status, scheduled_at, contact_id')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (readError) {
      if (isMissingTableError(readError)) {
        return NextResponse.json(
          { error: 'appointments are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: readError.message }, { status: 500 });
    }
    if (!current) {
      return NextResponse.json(
        { error: 'appointment not found' },
        { status: 404 },
      );
    }

    const updates: Record<string, unknown> = {};

    if (body.status !== undefined) {
      if (!isValidAppointmentStatus(body.status)) {
        return NextResponse.json(
          { error: 'invalid status' },
          { status: 400 },
        );
      }
      if (
        !canTransitionAppointment(
          current.status as AppointmentStatus,
          body.status as AppointmentStatus,
        )
      ) {
        return NextResponse.json(
          {
            error: `cannot move an appointment from ${current.status} to ${body.status}`,
          },
          { status: 409 },
        );
      }
      updates.status = body.status;
    }

    if (body.scheduled_at !== undefined) {
      const validated = validateAppointmentInput({
        contact_id: current.contact_id,
        scheduled_at: body.scheduled_at,
      });
      if (!validated.ok) {
        return NextResponse.json({ error: validated.error }, { status: 400 });
      }
      updates.scheduled_at = validated.scheduledAt.toISOString();
    }

    if (body.purpose !== undefined) {
      if (body.purpose !== null && typeof body.purpose !== 'string') {
        return NextResponse.json(
          { error: 'purpose must be text' },
          { status: 400 },
        );
      }
      const purpose =
        typeof body.purpose === 'string' ? body.purpose.trim() || null : null;
      if (purpose && purpose.length > 500) {
        return NextResponse.json(
          { error: 'purpose is too long (max 500 characters)' },
          { status: 400 },
        );
      }
      updates.purpose = purpose;
    }

    if (Object.keys(updates).length === 0) {
      return NextResponse.json(
        { error: 'nothing to update' },
        { status: 400 },
      );
    }

    const { data, error } = await supabase
      .from('appointments')
      .update(updates)
      .eq('id', id)
      .eq('account_id', accountId)
      .select(APPOINTMENT_SELECT)
      .single();
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    return NextResponse.json({ appointment: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}
