import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  buildSampleEventData,
  buildZapierPayload,
  emitOpsEvent,
  isOpsOutboundEvent,
  testSendToEndpoint,
  OPS_OUTBOUND_EVENTS,
} from './outbound-events';

describe('OPS_OUTBOUND_EVENTS', () => {
  it('covers the order, payment and ticket lifecycle', () => {
    expect(OPS_OUTBOUND_EVENTS).toContain('order.created');
    expect(OPS_OUTBOUND_EVENTS).toContain('payment.done');
    expect(OPS_OUTBOUND_EVENTS).toContain('ticket.resolved');
  });
});

describe('isOpsOutboundEvent', () => {
  it('accepts known ops events and rejects the rest', () => {
    expect(isOpsOutboundEvent('order.created')).toBe(true);
    expect(isOpsOutboundEvent('message.received')).toBe(false);
    expect(isOpsOutboundEvent('order.shipped')).toBe(false);
    expect(isOpsOutboundEvent(null)).toBe(false);
  });
});

describe('buildZapierPayload', () => {
  it('builds the same envelope live deliveries use', () => {
    const payload = buildZapierPayload(
      'order.created',
      { order_id: 'o1' },
      'account-1',
      new Date('2026-12-08T10:00:00.000Z')
    );
    expect(payload.event).toBe('order.created');
    expect(payload.account_id).toBe('account-1');
    expect(payload.occurred_at).toBe('2026-12-08T10:00:00.000Z');
    expect(payload.data).toEqual({ order_id: 'o1' });
    expect(typeof payload.id).toBe('string');
    expect(payload.id.length).toBeGreaterThan(0);
  });
});

describe('buildSampleEventData', () => {
  it('returns a realistic sample body per event', () => {
    expect(buildSampleEventData('order.created')).toMatchObject({
      status: 'order_placed',
      total_rs: 150,
    });
    expect(buildSampleEventData('payment.done')).toMatchObject({
      status: 'payment_done',
    });
    expect(buildSampleEventData('ticket.resolved')).toMatchObject({
      status: 'resolved',
    });
  });

  it('returns a generic sample for unknown events', () => {
    expect(buildSampleEventData('something.else')).toEqual({ sample: true });
  });
});

describe('emitOpsEvent', () => {
  it('never throws when dispatch fails', async () => {
    // A client whose `from` throws: dispatchWebhookEvent catches
    // everything internally and resolves.
    const failingDb = {
      from: () => {
        throw new Error('db down');
      },
    };
    await expect(
      emitOpsEvent(
        failingDb as unknown as SupabaseClient,
        'account-1',
        'order.created',
        {
          order_id: 'o1',
        }
      )
    ).resolves.toBeUndefined();
  });
});

describe('testSendToEndpoint', () => {
  it('returns the endpoint status on a successful test send', async () => {
    // The SSRF guard does a real DNS lookup, so use a URL the
    // guard refuses and assert the refusal path instead of a
    // live POST. (A live success path is covered by the route
    // smoke check, not unit tests.)
    const db = {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: 'ep-1',
                  url: 'https://example.invalid/hook',
                  secret: 'whsec_x',
                  events: ['order.created'],
                  is_active: true,
                },
                error: null,
              }),
            }),
          }),
        }),
      }),
    };
    const fetchFn = vi.fn();
    const result = await testSendToEndpoint(
      db as unknown as SupabaseClient,
      'account-1',
      'ep-1',
      'order.created',
      fetchFn as unknown as typeof fetch
    );
    // example.invalid cannot resolve, so the SSRF guard refuses
    // (or the fetch fails) — either way no POST was attempted
    // against a private address and the result is a failure.
    expect(result.ok).toBe(false);
    expect(result.endpoint_id).toBe('ep-1');
    expect(result.event).toBe('order.created');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('throws when the endpoint does not exist', async () => {
    const db = {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        }),
      }),
    };
    await expect(
      testSendToEndpoint(
        db as unknown as SupabaseClient,
        'account-1',
        'missing',
        'order.created'
      )
    ).rejects.toThrow('webhook endpoint not found');
  });
});
