import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  getBusinessHoursStatus,
  updateOpsSettings,
  validateBusinessHours,
} from '@/lib/ops/business-hours';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/ops/business-hours — the account's business-hours
 * config + whether right now is inside it. Agent+.
 *
 * PATCH /api/ops/business-hours — admin-only: change the
 * business-hours window. Body:
 *   { business_hours: { enabled?, start?, end?, timezone? } }
 * Times are "HH:MM" 24-hour; timezone is IANA
 * (default Asia/Karachi). Validation errors are 400.
 *
 * The away reply itself is NOT sent here — the webhook calls
 * `getBusinessHoursStatus` and sends the existing off-hours
 * reply when `within` is false (wiring owed, see
 * src/lib/ops/business-hours.ts).
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const status = await getBusinessHoursStatus(supabase, accountId);
    return NextResponse.json({
      business_hours: status.settings,
      within: status.within,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const record =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};

    const validated = validateBusinessHours(record.business_hours);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 }
      );
    }

    try {
      const next = await updateOpsSettings(supabase, accountId, {
        business_hours: validated.config,
      });
      return NextResponse.json({
        success: true,
        business_hours: next.business_hours,
      });
    } catch (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'Business hours are not available yet' },
          { status: 500 }
        );
      }
      throw error;
    }
  } catch (error) {
    return toErrorResponse(error);
  }
}
