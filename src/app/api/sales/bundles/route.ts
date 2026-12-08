import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getStorePrices } from '@/lib/store-prices';
import { validateBundleItems } from '@/lib/sales/bundles';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/sales/bundles — list the account's bundles, newest
 * first. A missing table (migration 074 not applied) reads as
 * an empty list, never a 500.
 *
 * POST /api/sales/bundles — create a bundle. Body:
 *   { name, items: [{ service_name, quantity, unit_price_rs }],
 *     bundle_price_rs }
 * Every item is validated against the verified store price list
 * server-side; bundle_price_rs is admin-set and must be > 0.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const { data, error } = await supabase
      .from('bundles')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false });

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ bundles: [] });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ bundles: data ?? [] });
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
        { error: 'bundle must be a JSON object' },
        { status: 400 },
      );
    }

    const name =
      typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) {
      return NextResponse.json(
        { error: 'name is required' },
        { status: 400 },
      );
    }

    const bundlePrice = body.bundle_price_rs;
    if (
      typeof bundlePrice !== 'number' ||
      !Number.isFinite(bundlePrice) ||
      bundlePrice <= 0
    ) {
      return NextResponse.json(
        { error: 'bundle_price_rs must be a number greater than 0' },
        { status: 400 },
      );
    }

    const entries = await getStorePrices();
    const validated = validateBundleItems(body.items, entries);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 },
      );
    }

    const { data, error } = await supabase
      .from('bundles')
      .insert({
        account_id: accountId,
        name,
        items: validated.items,
        bundle_price_rs: bundlePrice,
        is_active: body.is_active === undefined ? true : Boolean(body.is_active),
      })
      .select()
      .single();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'bundles are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ bundle: data }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
