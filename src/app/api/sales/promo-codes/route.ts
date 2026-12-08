import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import {
  validatePromoInput,
  type PromoInput,
} from '@/lib/sales/promo-codes';

/**
 * GET /api/sales/promo-codes — list the account's promo codes,
 * newest first. A missing table reads as an empty list.
 *
 * POST /api/sales/promo-codes — create a code. Body:
 *   { code, discount_type: 'percent'|'flat', discount_value,
 *     expires_at?, max_uses?, is_active? }
 * The code is stored uppercase; a duplicate code for the account
 * returns 409.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const { data, error } = await supabase
      .from('promo_codes')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false });

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ promo_codes: [] });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ promo_codes: data ?? [] });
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
        { error: 'promo code must be a JSON object' },
        { status: 400 },
      );
    }

    const validated = validatePromoInput(body as Record<string, unknown>);
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 });
    }
    const values = validated.values as PromoInput;

    const { data, error } = await supabase
      .from('promo_codes')
      .insert({
        account_id: accountId,
        code: values.code,
        discount_type: values.discount_type,
        discount_value: values.discount_value,
        expires_at: values.expires_at ?? null,
        max_uses: values.max_uses ?? null,
        is_active: values.is_active ?? true,
      })
      .select()
      .single();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'promo codes are not available yet' },
          { status: 500 },
        );
      }
      if (error.code === '23505') {
        return NextResponse.json(
          { error: 'a promo code with this code already exists' },
          { status: 409 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ promo_code: data }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
