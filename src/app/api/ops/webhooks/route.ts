import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  WEBHOOK_PUBLIC_COLUMNS,
  serializeWebhookEndpoint,
} from '@/lib/webhooks/endpoints';

/**
 * GET /api/ops/webhooks — outbound webhook endpoints for the
 * account plus their recent delivery state. Delivery state
 * comes from the `webhook_endpoints` table itself
 * (last_delivery_at / failure_count / is_active): there is NO
 * per-delivery log table, so "recent deliveries" here is the
 * latest delivery state per endpoint, not a delivery history.
 * A webhook_deliveries table would be needed for a true log.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const { data, error } = await supabase
      .from('webhook_endpoints')
      .select(WEBHOOK_PUBLIC_COLUMNS)
      .eq('account_id', accountId)
      .order('created_at', { ascending: false });

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const endpoints = (data ?? []).map((r) =>
      serializeWebhookEndpoint(r as Record<string, unknown>)
    );

    const recentDeliveries = endpoints
      .filter((e) => e.last_delivery_at !== null)
      .map((e) => ({
        endpoint_id: e.id,
        url: e.url,
        last_delivery_at: e.last_delivery_at,
        failure_count: e.failure_count,
        is_active: e.is_active,
      }))
      .sort((a, b) =>
        (b.last_delivery_at ?? '') < (a.last_delivery_at ?? '') ? -1 : 1
      );

    return NextResponse.json({
      endpoints,
      recent_deliveries: recentDeliveries,
      deliveries_note:
        'Per-delivery logs are not stored; this is the latest delivery state per endpoint.',
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
