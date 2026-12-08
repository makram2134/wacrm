import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getStorePrices } from '@/lib/store-prices';
import { validateBundleItems } from '@/lib/sales/bundles';
import { isMissingTableError } from '@/lib/sales/db';

type RouteParams = { params: Promise<{ id: string }> };

async function findBundle(
  supabase: SupabaseClient,
  accountId: string,
  id: string,
) {
  const { data, error } = await supabase
    .from('bundles')
    .select('*')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

/**
 * GET /api/sales/bundles/[id] — one bundle, scoped to the account.
 *
 * PUT / PATCH /api/sales/bundles/[id] — update name, items,
 * bundle_price_rs or is_active. Items are re-validated against
 * the verified store price list when provided.
 *
 * DELETE /api/sales/bundles/[id] — soft delete: is_active=false.
 * Orders that already reference the bundle keep working
 * (orders.bundle_id is SET NULL only on a hard delete).
 */
export async function GET(_request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const bundle = await findBundle(supabase, accountId, id).catch(
      (error: unknown) => {
        if (isMissingTableError(error)) return null;
        throw error;
      },
    );
    if (!bundle) {
      return NextResponse.json({ error: 'bundle not found' }, { status: 404 });
    }
    return NextResponse.json({ bundle });
  } catch (error) {
    return toErrorResponse(error);
  }
}

async function updateBundle(request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'bundle must be a JSON object' },
        { status: 400 },
      );
    }

    const patch: Record<string, unknown> = {};

    if (body.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) {
        return NextResponse.json(
          { error: 'name must not be empty' },
          { status: 400 },
        );
      }
      patch.name = name;
    }

    if (body.bundle_price_rs !== undefined) {
      if (
        typeof body.bundle_price_rs !== 'number' ||
        !Number.isFinite(body.bundle_price_rs) ||
        body.bundle_price_rs <= 0
      ) {
        return NextResponse.json(
          { error: 'bundle_price_rs must be a number greater than 0' },
          { status: 400 },
        );
      }
      patch.bundle_price_rs = body.bundle_price_rs;
    }

    if (body.items !== undefined) {
      const entries = await getStorePrices();
      const validated = validateBundleItems(body.items, entries);
      if (!validated.ok) {
        return NextResponse.json(
          { error: validated.errors.join('; ') },
          { status: 400 },
        );
      }
      patch.items = validated.items;
    }

    if (body.is_active !== undefined) {
      patch.is_active = Boolean(body.is_active);
    }

    if (Object.keys(patch).length === 0) {
      return NextResponse.json(
        { error: 'nothing to update' },
        { status: 400 },
      );
    }
    patch.updated_at = new Date().toISOString();

    const { data, error } = await supabase
      .from('bundles')
      .update(patch)
      .eq('id', id)
      .eq('account_id', accountId)
      .select()
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'bundles are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json({ error: 'bundle not found' }, { status: 404 });
    }
    return NextResponse.json({ bundle: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request, { params }: RouteParams) {
  return updateBundle(request, { params });
}

export async function PATCH(request: Request, { params }: RouteParams) {
  return updateBundle(request, { params });
}

export async function DELETE(_request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const { data, error } = await supabase
      .from('bundles')
      .update({ is_active: false, updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('account_id', accountId)
      .select()
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'bundles are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json({ error: 'bundle not found' }, { status: 404 });
    }
    return NextResponse.json({ bundle: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}
