import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import { validatePromoInput } from '@/lib/sales/promo-codes';

type RouteParams = { params: Promise<{ id: string }> };

/**
 * GET /api/sales/promo-codes/[id] — one promo code, scoped to
 * the account.
 *
 * PUT / PATCH /api/sales/promo-codes/[id] — update the code,
 * discount, expiry, use limit or is_active. A percent discount
 * is capped at 100 against the code's effective type.
 *
 * DELETE /api/sales/promo-codes/[id] — soft delete:
 * is_active=false, so past orders keep their promo_code value
 * and the use history is preserved.
 */
export async function GET(_request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const { data, error } = await supabase
      .from('promo_codes')
      .select('*')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'promo code not found' },
          { status: 404 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json(
        { error: 'promo code not found' },
        { status: 404 },
      );
    }
    return NextResponse.json({ promo_code: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}

async function updatePromoCode(request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'promo code must be a JSON object' },
        { status: 400 },
      );
    }

    const validated = validatePromoInput(
      body as Record<string, unknown>,
      true,
    );
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 });
    }
    const patch = { ...validated.values } as Record<string, unknown>;
    if (Object.keys(patch).length === 0) {
      return NextResponse.json(
        { error: 'nothing to update' },
        { status: 400 },
      );
    }

    // Percent cap against the code's effective type.
    if (typeof patch.discount_value === 'number') {
      const { data: current } = await supabase
        .from('promo_codes')
        .select('discount_type')
        .eq('id', id)
        .eq('account_id', accountId)
        .maybeSingle();
      const effectiveType =
        (patch.discount_type as string | undefined) ??
        (current as { discount_type?: string } | null)?.discount_type;
      if (effectiveType === 'percent' && patch.discount_value > 100) {
        return NextResponse.json(
          { error: 'a percent discount cannot be more than 100' },
          { status: 400 },
        );
      }
    }

    patch.updated_at = new Date().toISOString();

    const { data, error } = await supabase
      .from('promo_codes')
      .update(patch)
      .eq('id', id)
      .eq('account_id', accountId)
      .select()
      .maybeSingle();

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
    if (!data) {
      return NextResponse.json(
        { error: 'promo code not found' },
        { status: 404 },
      );
    }
    return NextResponse.json({ promo_code: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request, { params }: RouteParams) {
  return updatePromoCode(request, { params });
}

export async function PATCH(request: Request, { params }: RouteParams) {
  return updatePromoCode(request, { params });
}

export async function DELETE(_request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const { data, error } = await supabase
      .from('promo_codes')
      .update({ is_active: false, updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('account_id', accountId)
      .select()
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'promo codes are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json(
        { error: 'promo code not found' },
        { status: 404 },
      );
    }
    return NextResponse.json({ promo_code: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}
