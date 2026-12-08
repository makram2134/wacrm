/**
 * Outbound webhooks / Zapier (Phase 6, Ops, feature 3).
 *
 * BUILDS ON the existing webhook system in src/lib/webhooks/ —
 * it does NOT write a second one:
 *
 *   - endpoints + signing secrets live in the existing
 *     `webhook_endpoints` table (migration 028);
 *   - delivery goes through the existing `dispatchWebhookEvent`
 *     (src/lib/webhooks/deliver.ts): same HMAC-signed envelope,
 *     same SSRF guard, same failure counting / auto-disable;
 *   - URL validation, secret handling and the public endpoint
 *     shape are reused from src/lib/webhooks/endpoints.ts.
 *
 * What this module adds is the OPS event vocabulary — the
 * business events Zapier/automation users care about (an order
 * was created, a payment completed, a support ticket resolved)
 * — plus Zapier-compatible payload builders and a test-send
 * helper. The payload envelope is byte-for-byte the shape
 * `dispatchWebhookEvent` already sends ({ id, event,
 * occurred_at, account_id, data }), so a Zapier "Catch Hook"
 * trigger receives exactly what a live delivery sends.
 *
 * KNOWN GAP (closed in Phase 6): the canonical event list lives
 * in src/lib/webhooks/events.ts, which is outside this
 * feature's file ownership, so the new names were NOT in
 * `WEBHOOK_EVENTS` at first. The Phase 6 coordinator added
 * them there and removed the cast below — the subscriptions
 * column is a free `text[]`, so dispatch matches them at
 * runtime exactly like the inbox events.
 *
 * WIRING OWED: emission must be called at the source of each
 * event. This module does NOT edit the existing order/payment/
 * ticket routes. The exact call sites are listed in the Phase 6
 * report (emitOpsEvent(db, accountId, '<event>', {...}) after
 * the successful write in each route).
 */

import { randomUUID } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';

import { decrypt } from '@/lib/whatsapp/encryption';
import { dispatchWebhookEvent, DELIVERY_TIMEOUT_MS } from '@/lib/webhooks/deliver';
import type { WebhookEvent } from '@/lib/webhooks/events';
import { buildSignatureHeader } from '@/lib/webhooks/sign';
import { isDeliverableUrl } from '@/lib/webhooks/ssrf';

/**
 * Ops outbound events. Zapier-style dotted names, distinct from
 * the inbox events in src/lib/webhooks/events.ts
 * (message.received, message.status_updated,
 * conversation.created).
 */
export const OPS_OUTBOUND_EVENTS = [
  'order.created',
  'order.delivered',
  'order.cancelled',
  'payment.done',
  'ticket.resolved',
  'conversation.created',
] as const;

export type OpsOutboundEvent = (typeof OPS_OUTBOUND_EVENTS)[number];

export const OPS_OUTBOUND_EVENT_DESCRIPTIONS: Record<
  OpsOutboundEvent,
  string
> = {
  'order.created': 'A new order was placed',
  'order.delivered': 'An order was marked delivered',
  'order.cancelled': 'An order was cancelled',
  'payment.done': 'A payment was completed for an order',
  'ticket.resolved': 'A support ticket was resolved',
  'conversation.created': 'A new conversation was opened for a contact',
};

export function isOpsOutboundEvent(
  value: unknown
): value is OpsOutboundEvent {
  return (
    typeof value === 'string' &&
    (OPS_OUTBOUND_EVENTS as readonly string[]).includes(value)
  );
}

export interface ZapierPayload {
  /** Per-delivery uuid the receiver can dedupe on. */
  id: string;
  event: string;
  occurred_at: string;
  account_id: string;
  data: unknown;
}

/**
 * Pure: build the Zapier-compatible payload envelope for an
 * event. Same shape `dispatchWebhookEvent` sends, so a test
 * payload and a live delivery are indistinguishable to the
 * receiver (modulo the delivery `id`).
 */
export function buildZapierPayload(
  event: OpsOutboundEvent | WebhookEvent,
  data: unknown,
  accountId: string,
  now: Date = new Date()
): ZapierPayload {
  return {
    id: randomUUID(),
    event,
    occurred_at: now.toISOString(),
    account_id: accountId,
    data,
  };
}

/**
 * Pure: a realistic sample `data` body per event, for the
 * test-send button. Values are illustrative shapes (an order
 * id, a total in Rs, a ticket id) — never real rows.
 */
export function buildSampleEventData(event: string): Record<string, unknown> {
  switch (event) {
    case 'order.created':
      return {
        order_id: '00000000-0000-0000-0000-000000000000',
        contact_id: '00000000-0000-0000-0000-000000000000',
        service_name: 'Sample service',
        quantity: 1,
        total_rs: 150,
        status: 'order_placed',
      };
    case 'order.delivered':
      return {
        order_id: '00000000-0000-0000-0000-000000000000',
        status: 'delivered',
      };
    case 'order.cancelled':
      return {
        order_id: '00000000-0000-0000-0000-000000000000',
        status: 'cancelled',
      };
    case 'payment.done':
      return {
        order_id: '00000000-0000-0000-0000-000000000000',
        amount_rs: 150,
        status: 'payment_done',
      };
    case 'ticket.resolved':
      return {
        ticket_id: '00000000-0000-0000-0000-000000000000',
        status: 'resolved',
      };
    case 'conversation.created':
      return {
        conversation_id: '00000000-0000-0000-0000-000000000000',
        contact_id: '00000000-0000-0000-0000-000000000000',
      };
    default:
      return { sample: true };
  }
}

/**
 * Emit an ops event to every active endpoint subscribed to it.
 * Best-effort, never throws — callers fire it AFTER the
 * successful write at the event's source, where a failed
 * delivery must not roll back the order/payment/ticket.
 */
export async function emitOpsEvent(
  db: SupabaseClient,
  accountId: string,
  event: OpsOutboundEvent,
  data: unknown
): Promise<void> {
  await dispatchWebhookEvent(db, accountId, event, data);
}

export interface WebhookEndpointRow {
  id: string;
  url: string;
  secret: string;
  events: string[];
  is_active: boolean;
}

export type TestSendResult =
  | {
      ok: true;
      status: number;
      endpoint_id: string;
      url: string;
      event: string;
    }
  | {
      ok: false;
      status: number | null;
      endpoint_id: string;
      url: string;
      event: string;
      error: string;
    };

/**
 * Test-send one event to one configured endpoint: builds the
 * exact payload a live delivery would send, signs it with the
 * endpoint's stored secret, and POSTs it once. A test-send is
 * NOT a delivery — it never touches `failure_count` or
 * `last_delivery_at`, so a failed test cannot auto-disable the
 * endpoint. Throws only when the endpoint row is missing or its
 * secret cannot be decrypted (caller turns that into a 404/500).
 */
export async function testSendToEndpoint(
  db: SupabaseClient,
  accountId: string,
  endpointId: string,
  event: OpsOutboundEvent | WebhookEvent,
  fetchFn: typeof fetch = fetch
): Promise<TestSendResult> {
  const { data, error } = await db
    .from('webhook_endpoints')
    .select('id, url, secret, events, is_active')
    .eq('account_id', accountId)
    .eq('id', endpointId)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data) throw new Error('webhook endpoint not found');
  const row = data as WebhookEndpointRow;

  const payload = JSON.stringify(
    buildZapierPayload(event, buildSampleEventData(event), accountId)
  );
  const tsSeconds = Math.floor(Date.now() / 1000);

  if (!(await isDeliverableUrl(row.url))) {
    return {
      ok: false,
      status: null,
      endpoint_id: row.id,
      url: row.url,
      event,
      error: 'endpoint URL is not a deliverable public URL',
    };
  }

  let secret: string;
  try {
    secret = decrypt(row.secret);
  } catch {
    throw new Error('webhook endpoint secret could not be decrypted');
  }

  try {
    const res = await fetchFn(row.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Wacrm-Event': event,
        'X-Wacrm-Webhook-Id': row.id,
        'X-Wacrm-Signature': buildSignatureHeader(payload, secret, tsSeconds),
      },
      body: payload,
      redirect: 'manual',
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        endpoint_id: row.id,
        url: row.url,
        event,
        error: `endpoint responded ${res.status}`,
      };
    }
    return {
      ok: true,
      status: res.status,
      endpoint_id: row.id,
      url: row.url,
      event,
    };
  } catch (err) {
    return {
      ok: false,
      status: null,
      endpoint_id: row.id,
      url: row.url,
      event,
      error: err instanceof Error ? err.message : 'delivery failed',
    };
  }
}
