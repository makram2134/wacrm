import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isWebhookEvent } from '@/lib/webhooks/events';
import {
  isOpsOutboundEvent,
  testSendToEndpoint,
  type OpsOutboundEvent,
} from '@/lib/ops/outbound-events';

/**
 * POST /api/ops/webhooks/test — test-send one event to one
 * configured endpoint. Body: { endpoint_id, event }. The event
 * may be an ops event (order.created, payment.done,
 * ticket.resolved, ...) or an existing inbox event
 * (message.received, ...). Sends the exact payload a live
 * delivery would send (sample data), signed with the
 * endpoint's stored secret. A test-send never touches
 * failure_count / last_delivery_at, so a failed test cannot
 * auto-disable the endpoint.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'request body must be a JSON object' },
        { status: 400 }
      );
    }

    const endpointId =
      typeof body.endpoint_id === 'string' ? body.endpoint_id.trim() : '';
    if (!endpointId) {
      return NextResponse.json(
        { error: 'endpoint_id is required' },
        { status: 400 }
      );
    }

    if (
      !isOpsOutboundEvent(body.event) &&
      !isWebhookEvent(body.event)
    ) {
      return NextResponse.json(
        { error: "'event' must be a known webhook event name" },
        { status: 400 }
      );
    }
    const event = body.event as OpsOutboundEvent;

    let result;
    try {
      result = await testSendToEndpoint(
        supabase,
        accountId,
        endpointId,
        event
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'test send failed';
      const status =
        message === 'webhook endpoint not found' ? 404 : 500;
      return NextResponse.json({ error: message }, { status });
    }

    return NextResponse.json(result, { status: result.ok ? 200 : 502 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
