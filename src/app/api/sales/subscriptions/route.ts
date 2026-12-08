import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getStorePrices } from '@/lib/store-prices';
import { isMissingTableError } from '@/lib/sales/db';
import {
  createSubscriptionsStore,
  SUBSCRIPTION_STRINGS,
  validateSubscriptionInput,
} from '@/lib/sales/subscriptions';

/**
 * GET /api/sales/subscriptions — list the account's subscriptions,
 * newest first. A missing table reads as an empty list.
 *
 * POST /api/sales/subscriptions — create a subscription. Body:
 *   { contact_id, service_name, quantity?, unit_price_rs,
 *     interval_days?, next_renewal_at? }
 * The service and price are validated against the verified store
 * price list server-side; next_renewal_at defaults to now +
 * interval_days.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const store = createSubscriptionsStore(supabase);
    const subscriptions = await store.list(accountId);
    return NextResponse.json({ subscriptions });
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
        { error: 'subscription must be a JSON object' },
        { status: 400 }
      );
    }

    const entries = await getStorePrices();
    const validated = validateSubscriptionInput(
      body as Record<string, unknown>,
      entries
    );
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 });
    }

    const store = createSubscriptionsStore(supabase);
    try {
      const subscription = await store.create({
        account_id: accountId,
        ...validated.values,
      });
      return NextResponse.json({ subscription }, { status: 201 });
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
