import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  loadPaymentSettings,
  savePaymentSettings,
} from '@/lib/payments/settings';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/sales/payment-settings — the account's JazzCash /
 * Easypaisa details, or all-null defaults when no row exists yet
 * (or migration 075 is not applied — never a 500 on GET).
 *
 * PUT /api/sales/payment-settings — upsert the settings (admin
 * only). The body may be partial; provided fields are validated
 * and merged over the current settings. These are display
 * details only — no merchant API is connected, so a payment is
 * confirmed only when proof arrives and an agent confirms it.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const settings = await loadPaymentSettings(supabase, accountId);
    return NextResponse.json({ settings });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'settings must be a JSON object' },
        { status: 400 }
      );
    }

    const saved = await savePaymentSettings(supabase, accountId, body);
    if (!saved.ok) {
      return NextResponse.json(
        { error: saved.errors.join('; ') },
        { status: 400 }
      );
    }

    return NextResponse.json({ settings: saved.settings });
  } catch (error) {
    if (isMissingTableError(error)) {
      return NextResponse.json(
        { error: 'payment settings are not available yet' },
        { status: 500 }
      );
    }
    return toErrorResponse(error);
  }
}
