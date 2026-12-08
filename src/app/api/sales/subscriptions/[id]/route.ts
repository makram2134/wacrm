import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import {
  createSubscriptionsStore,
  SUBSCRIPTION_STRINGS,
} from '@/lib/sales/subscriptions';

type RouteParams = { params: Promise<{ id: string }> };

/**
 * PATCH /api/sales/subscriptions/[id] — pause/resume a
 * subscription. Body: { is_active: boolean }.
 *
 * DELETE /api/sales/subscriptions/[id] — cancel a subscription
 * (soft: is_active=false, so the history is preserved).
 */
export async function PATCH(request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'subscription update must be a JSON object' },
        { status: 400 }
      );
    }
    if (typeof body.is_active !== 'boolean') {
      return NextResponse.json(
        { error: SUBSCRIPTION_STRINGS['sales.subscriptions.invalidIsActive'] },
        { status: 400 }
      );
    }

    const store = createSubscriptionsStore(supabase);
    try {
      const subscription = await store.update(id, accountId, {
        is_active: body.is_active,
      });
      if (!subscription) {
        return NextResponse.json(
          { error: SUBSCRIPTION_STRINGS['sales.subscriptions.notFound'] },
          { status: 404 }
        );
      }
      return NextResponse.json({ subscription });
    } catch (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: SUBSCRIPTION_STRINGS['sales.subscriptions.unavailable'] },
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

export async function DELETE(_request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const store = createSubscriptionsStore(supabase);
    try {
      const subscription = await store.update(id, accountId, {
        is_active: false,
      });
      if (!subscription) {
        return NextResponse.json(
          { error: SUBSCRIPTION_STRINGS['sales.subscriptions.notFound'] },
          { status: 404 }
        );
      }
      return NextResponse.json({ subscription });
    } catch (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: SUBSCRIPTION_STRINGS['sales.subscriptions.unavailable'] },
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
