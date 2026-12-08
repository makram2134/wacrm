import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  defaultSalesSettings,
  loadSalesSettings,
  validateSalesSettings,
} from '@/lib/sales/settings';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/sales/settings — the account's sales settings, or the
 * defaults when no row exists yet (or migration 074 is not
 * applied — never a 500 on GET).
 *
 * PUT /api/sales/settings — upsert the settings (admin only).
 * The body may be partial; provided fields are validated and
 * merged over the current settings.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const settings = await loadSalesSettings(supabase, accountId);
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
        { status: 400 },
      );
    }

    const current = await loadSalesSettings(supabase, accountId);
    const merged = {
      negotiation_max_discount_pct:
        body.negotiation_max_discount_pct ?? current.negotiation_max_discount_pct,
      loyalty_discount_pct:
        body.loyalty_discount_pct ?? current.loyalty_discount_pct,
      loyalty_min_delivered_orders:
        body.loyalty_min_delivered_orders ?? current.loyalty_min_delivered_orders,
      referral_discount_pct:
        body.referral_discount_pct ?? current.referral_discount_pct,
      referral_enabled: body.referral_enabled ?? current.referral_enabled,
    };
    const validated = validateSalesSettings(merged);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 },
      );
    }

    const { data, error } = await supabase
      .from('sales_settings')
      .upsert(
        {
          account_id: accountId,
          ...validated.settings,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'account_id' },
      )
      .select()
      .single();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'sales settings are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({
      settings: data ?? {
        ...defaultSalesSettings(accountId),
        ...validated.settings,
      },
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
