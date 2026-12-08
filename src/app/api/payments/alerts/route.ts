import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  createSupabasePaymentAlertsStore,
  type AlertResolution,
} from '@/lib/payments/alerts';

/**
 * GET /api/payments/alerts — the account's open payment alerts,
 * newest first. Never a 500 when the table is missing (the store
 * reads fail open to []).
 *
 * PATCH /api/payments/alerts — { alert_id, status } with status
 * 'resolved' | 'dismissed'. 404 when the alert does not exist.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const store = createSupabasePaymentAlertsStore(supabase);
    const alerts = await store.listOpenAlerts(accountId);
    return NextResponse.json({ alerts });
  } catch (error) {
    return toErrorResponse(error);
  }
}

function isResolution(value: unknown): value is AlertResolution {
  return value === 'resolved' || value === 'dismissed';
}

export async function PATCH(request: Request) {
  try {
    const { supabase } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'body must be a JSON object' },
        { status: 400 }
      );
    }
    const { alert_id: alertId, status } = body as Record<string, unknown>;
    if (typeof alertId !== 'string' || !alertId) {
      return NextResponse.json(
        { error: 'alert_id is required' },
        { status: 400 }
      );
    }
    if (!isResolution(status)) {
      return NextResponse.json(
        { error: "status must be 'resolved' or 'dismissed'" },
        { status: 400 }
      );
    }

    const store = createSupabasePaymentAlertsStore(supabase);
    const alert = await store.resolveAlert(alertId, status);
    if (!alert) {
      return NextResponse.json({ error: 'alert not found' }, { status: 404 });
    }
    return NextResponse.json({ alert });
  } catch (error) {
    return toErrorResponse(error);
  }
}
