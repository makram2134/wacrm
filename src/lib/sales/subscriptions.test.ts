import { describe, it, expect } from 'vitest';
import {
  buildRenewalText,
  nextRenewalAt,
  runDueSubscriptions,
  validateSubscriptionInput,
  type SubscriptionRow,
  type SubscriptionsStore,
} from './subscriptions';
import type { SalesFollowUpInsert } from './store-helpers';
import { FALLBACK_PRICES } from '@/lib/store-prices';

function makeRow(overrides: Partial<SubscriptionRow> = {}): SubscriptionRow {
  return {
    id: 'sub-1',
    account_id: 'acct-1',
    contact_id: 'contact-1',
    service_name: 'CapCut Pro Android (Monthly)',
    quantity: 1,
    unit_price_rs: 3000,
    interval_days: 30,
    next_renewal_at: '2026-12-10T00:00:00.000Z',
    is_active: true,
    last_order_id: null,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

class FakeStore implements SubscriptionsStore {
  rows: SubscriptionRow[];
  pendingRenewal = new Set<string>();
  conversations = new Map<string, string>();
  inserted: SalesFollowUpInsert[] = [];

  constructor(rows: SubscriptionRow[]) {
    this.rows = rows;
  }

  async list(accountId: string): Promise<SubscriptionRow[]> {
    return this.rows.filter((r) => r.account_id === accountId);
  }

  async listDue(beforeIso: string): Promise<SubscriptionRow[]> {
    return this.rows.filter(
      (r) => r.is_active && r.next_renewal_at <= beforeIso
    );
  }

  async create(
    input: Parameters<SubscriptionsStore['create']>[0]
  ): Promise<SubscriptionRow> {
    const row = makeRow({ ...input, id: `sub-${this.rows.length + 1}` });
    this.rows.push(row);
    return row;
  }

  async update(
    id: string,
    accountId: string,
    patch: Partial<Pick<SubscriptionRow, 'is_active' | 'next_renewal_at'>>
  ): Promise<SubscriptionRow | null> {
    const row = this.rows.find(
      (r) => r.id === id && r.account_id === accountId
    );
    if (!row) return null;
    Object.assign(row, patch);
    return row;
  }

  async findConversationId(
    accountId: string,
    contactId: string
  ): Promise<string | null> {
    return this.conversations.get(`${accountId}:${contactId}`) ?? null;
  }

  async hasPendingRenewalReminder(conversationId: string): Promise<boolean> {
    return this.pendingRenewal.has(conversationId);
  }

  async insertFollowUp(
    row: SalesFollowUpInsert
  ): Promise<{ id: string } | null> {
    this.inserted.push(row);
    this.pendingRenewal.add(row.conversation_id);
    return { id: `fu-${this.inserted.length}` };
  }
}

describe('nextRenewalAt', () => {
  it('advances by the interval in days', () => {
    expect(
      nextRenewalAt(new Date('2027-01-07T00:00:00.000Z'), 30).toISOString()
    ).toBe('2027-02-06T00:00:00.000Z');
  });

  it('advances a yearly interval', () => {
    expect(
      nextRenewalAt(new Date('2027-01-07T00:00:00.000Z'), 365).toISOString()
    ).toBe('2028-01-07T00:00:00.000Z');
  });
});

describe('buildRenewalText', () => {
  it('names the service, total and renewal date', () => {
    const text = buildRenewalText(
      'CapCut Pro Android (Monthly)',
      3000,
      new Date('2027-01-07T00:00:00.000Z')
    );
    expect(text).toContain('CapCut Pro Android (Monthly)');
    expect(text).toContain('Rs 3000');
    expect(text).toContain('2027-01-07');
  });
});

describe('validateSubscriptionInput', () => {
  const base = {
    contact_id: 'contact-1',
    service_name: 'CapCut Pro Android (Monthly)',
    unit_price_rs: 3000,
  };

  it('accepts a verified service at a verified tier', () => {
    const result = validateSubscriptionInput(
      base,
      FALLBACK_PRICES,
      new Date('2026-12-08T00:00:00.000Z')
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.values.quantity).toBe(1);
      expect(result.values.interval_days).toBe(30);
      expect(result.values.next_renewal_at).toBe('2027-01-07T00:00:00.000Z');
    }
  });

  it('accepts an explicit quantity, interval and renewal date', () => {
    const result = validateSubscriptionInput(
      {
        ...base,
        quantity: 2,
        interval_days: 365,
        next_renewal_at: '2027-06-01T00:00:00.000Z',
      },
      FALLBACK_PRICES
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.values.quantity).toBe(2);
      expect(result.values.interval_days).toBe(365);
      expect(result.values.next_renewal_at).toBe('2027-06-01T00:00:00.000Z');
    }
  });

  it('rejects an unknown service', () => {
    const result = validateSubscriptionInput(
      { ...base, service_name: 'Netflix Premium' },
      FALLBACK_PRICES
    );
    expect(result.ok).toBe(false);
  });

  it('rejects a price that is not a tier of the service', () => {
    const result = validateSubscriptionInput(
      { ...base, unit_price_rs: 120 },
      FALLBACK_PRICES
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('3000');
  });

  it('rejects a zero quantity and a zero interval', () => {
    expect(
      validateSubscriptionInput({ ...base, quantity: 0 }, FALLBACK_PRICES).ok
    ).toBe(false);
    expect(
      validateSubscriptionInput({ ...base, interval_days: 0 }, FALLBACK_PRICES)
        .ok
    ).toBe(false);
  });

  it('rejects a bad renewal date and a missing contact', () => {
    expect(
      validateSubscriptionInput(
        { ...base, next_renewal_at: 'not-a-date' },
        FALLBACK_PRICES
      ).ok
    ).toBe(false);
    expect(
      validateSubscriptionInput({ ...base, contact_id: ' ' }, FALLBACK_PRICES)
        .ok
    ).toBe(false);
  });
});

describe('runDueSubscriptions', () => {
  const now = new Date('2026-12-08T00:00:00.000Z');

  it('reminds for a due subscription and advances its renewal', async () => {
    const store = new FakeStore([makeRow()]);
    store.conversations.set('acct-1:contact-1', 'conv-1');
    const summary = await runDueSubscriptions(store, { now });
    expect(summary).toEqual({ processed: 1, reminded: 1, skipped: 0 });
    expect(store.inserted).toHaveLength(1);
    expect(store.inserted[0].kind).toBe('subscription_renewal');
    expect(store.inserted[0].scheduled_for).toBe('2026-12-10T00:00:00.000Z');
    expect(store.inserted[0].message_text).toContain(
      'CapCut Pro Android (Monthly)'
    );
    expect(store.rows[0].next_renewal_at).toBe('2027-01-09T00:00:00.000Z');
  });

  it('does not remind for a subscription renewing beyond the window', async () => {
    const store = new FakeStore([
      makeRow({ next_renewal_at: '2027-01-20T00:00:00.000Z' }),
    ]);
    store.conversations.set('acct-1:contact-1', 'conv-1');
    const summary = await runDueSubscriptions(store, { now });
    expect(summary).toEqual({ processed: 0, reminded: 0, skipped: 0 });
  });

  it('skips when a pending renewal reminder already exists (dedupe)', async () => {
    const store = new FakeStore([makeRow()]);
    store.conversations.set('acct-1:contact-1', 'conv-1');
    store.pendingRenewal.add('conv-1');
    const summary = await runDueSubscriptions(store, { now });
    expect(summary).toEqual({ processed: 1, reminded: 0, skipped: 1 });
    expect(store.inserted).toHaveLength(0);
    // Renewal is NOT advanced when no reminder was sent.
    expect(store.rows[0].next_renewal_at).toBe('2026-12-10T00:00:00.000Z');
  });

  it('skips when the contact has no conversation', async () => {
    const store = new FakeStore([makeRow()]);
    const summary = await runDueSubscriptions(store, { now });
    expect(summary).toEqual({ processed: 1, reminded: 0, skipped: 1 });
  });

  it('skips inactive subscriptions', async () => {
    const store = new FakeStore([makeRow({ is_active: false })]);
    store.conversations.set('acct-1:contact-1', 'conv-1');
    // listDue in the fake filters inactive; the runner also guards.
    const summary = await runDueSubscriptions(store, { now });
    expect(summary.reminded).toBe(0);
    expect(store.inserted).toHaveLength(0);
  });

  it('never creates an order — only a follow-up draft', async () => {
    const store = new FakeStore([makeRow()]);
    store.conversations.set('acct-1:contact-1', 'conv-1');
    await runDueSubscriptions(store, { now });
    expect(store.inserted[0].kind).toBe('subscription_renewal');
    expect(store.rows[0].last_order_id).toBeNull();
  });
});
