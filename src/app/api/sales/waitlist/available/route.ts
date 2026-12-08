import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import {
  createWaitlistStore,
  markAvailable,
  WAITLIST_STRINGS,
} from '@/lib/sales/waitlist';

/**
 * POST /api/sales/waitlist/available — mark a service available.
 * Body: { service_name }.
 *
 * Every waiting contact for that service gets a
 * 'waitlist_available' follow-up and flips to 'notified'.
 * Returns { service_name, notified, skipped, total }.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'mark-available must be a JSON object' },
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

    const store = createWaitlistStore(supabase);
    try {
      const summary = await markAvailable(store, {
        accountId,
        serviceName,
      });
      return NextResponse.json({ service_name: serviceName, ...summary });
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
