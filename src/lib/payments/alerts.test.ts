import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabasePaymentAlertsStore, type PaymentAlert } from './alerts';

/** Chainable mock query builder that awaits to `result`. */
function mockDb(result: { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'order', 'update', 'maybeSingle']) {
    chain[method] = vi.fn(() => chain);
  }
  // Await support: the builder is thenable.
  const promise = Promise.resolve(result);
  chain.then = promise.then.bind(promise);
  chain.catch = promise.catch.bind(promise);
  const from = vi.fn(() => chain);
  return {
    db: { from } as unknown as SupabaseClient,
    from,
    chain: chain as Record<string, ReturnType<typeof vi.fn>>,
  };
}

const ALERT: PaymentAlert = {
  id: 'a-1',
  account_id: 'acc-1',
  order_id: 'o-1',
  message_id: 'm-1',
  alert_type: 'amount_mismatch',
  detail: 'Screenshot shows Rs 100, order total is Rs 150.',
  status: 'open',
  created_at: '2026-12-08T10:00:00Z',
};

describe('listOpenAlerts', () => {
  it('returns open alerts for the account, newest first', async () => {
    const { db, chain } = mockDb({ data: [ALERT], error: null });
    const store = createSupabasePaymentAlertsStore(db);
    const alerts = await store.listOpenAlerts('acc-1');
    expect(alerts).toEqual([ALERT]);
    expect(chain.select).toHaveBeenCalledWith('*');
    expect(chain.eq).toHaveBeenCalledWith('account_id', 'acc-1');
    expect(chain.eq).toHaveBeenCalledWith('status', 'open');
    expect(chain.order).toHaveBeenCalledWith('created_at', {
      ascending: false,
    });
  });

  it('returns [] when the payment_alerts table does not exist yet', async () => {
    const { db } = mockDb({
      data: null,
      error: {
        code: '42P01',
        message: 'relation "payment_alerts" does not exist',
      },
    });
    const store = createSupabasePaymentAlertsStore(db);
    await expect(store.listOpenAlerts('acc-1')).resolves.toEqual([]);
  });

  it('returns [] on a schema-cache miss (PGRST205) too', async () => {
    const { db } = mockDb({
      data: null,
      error: { code: 'PGRST205', message: 'Could not find the table' },
    });
    const store = createSupabasePaymentAlertsStore(db);
    await expect(store.listOpenAlerts('acc-1')).resolves.toEqual([]);
  });

  it('throws on a non-missing-table error', async () => {
    const { db } = mockDb({
      data: null,
      error: { code: '42501', message: 'permission denied' },
    });
    const store = createSupabasePaymentAlertsStore(db);
    await expect(store.listOpenAlerts('acc-1')).rejects.toMatchObject({
      code: '42501',
    });
  });
});

describe('resolveAlert', () => {
  it('updates the status and returns the updated row', async () => {
    const updated = { ...ALERT, status: 'resolved' as const };
    const { db, chain } = mockDb({ data: updated, error: null });
    const store = createSupabasePaymentAlertsStore(db);
    const result = await store.resolveAlert('a-1', 'resolved');
    expect(result).toEqual(updated);
    expect(chain.update).toHaveBeenCalledWith({ status: 'resolved' });
    expect(chain.eq).toHaveBeenCalledWith('id', 'a-1');
  });

  it('accepts dismissed as a resolution', async () => {
    const { db, chain } = mockDb({
      data: { ...ALERT, status: 'dismissed' as const },
      error: null,
    });
    const store = createSupabasePaymentAlertsStore(db);
    await store.resolveAlert('a-1', 'dismissed');
    expect(chain.update).toHaveBeenCalledWith({ status: 'dismissed' });
  });

  it('returns null when the alert does not exist', async () => {
    const { db } = mockDb({ data: null, error: null });
    const store = createSupabasePaymentAlertsStore(db);
    await expect(store.resolveAlert('missing', 'resolved')).resolves.toBeNull();
  });

  it('throws on an update error', async () => {
    const { db } = mockDb({
      data: null,
      error: { message: 'update failed' },
    });
    const store = createSupabasePaymentAlertsStore(db);
    await expect(store.resolveAlert('a-1', 'resolved')).rejects.toMatchObject({
      message: 'update failed',
    });
  });
});
