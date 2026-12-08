import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import {
  createWaitlistStore,
  joinWaitlist,
  WAITLIST_STRINGS,
} from '@/lib/sales/waitlist';

/**
 * GET /api/sales/waitlist — list the account's waitlist entries,
 * newest first. Optional ?service= filter. A missing table reads
 * as an empty list.
 *
 * POST /api/sales/waitlist — join the waitlist. Body:
 *   { service_name, contact_id }
 * A duplicate join while already waiting returns the existing
 * row with already_waiting true, never a 409. The service is
 * NOT validated against the store price list — a waitlisted
 * service is by definition unavailable.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const service =
      new URL(request.url).searchParams.get('service') ?? undefined;
    const store = createWaitlistStore(supabase);
    const waitlist = await store.listByService(accountId, service);
    return NextResponse.json({ waitlist });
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
        { error: 'waitlist entry must be a JSON object' },
        { status: 400 }
      );
    }
    const serviceName =
      typeof body.service_name === 'string' ? body.service_name.trim() : '';
    if (!serviceName) {
      return NextResponse.json(
        { error: WAITLIST_STRINGS['sales.waitlist.serviceRequired'] },
        { status: 400 }
      );
    }
    const contactId =
      typeof body.contact_id === 'string' ? body.contact_id.trim() : '';
    if (!contactId) {
      return NextResponse.json(
        { error: WAITLIST_STRINGS['sales.waitlist.contactRequired'] },
        { status: 400 }
      );
    }

    const store = createWaitlistStore(supabase);
    try {
      const { row, alreadyWaiting } = await joinWaitlist(store, {
        accountId,
        serviceName,
        contactId,
      });
      return NextResponse.json(
        { waitlist: row, already_waiting: alreadyWaiting },
        { status: 201 }
      );
    } catch (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: WAITLIST_STRINGS['sales.waitlist.unavailable'] },
          { status: 500 }
        );
      }
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Unknown error' },
        { status: 500 }
      );
    }
  } catch (error) {
    return toErrorResponse(error);
  }
}
