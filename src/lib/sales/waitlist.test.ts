import { describe, it, expect } from 'vitest';
import {
  buildWaitlistAvailableText,
  joinWaitlist,
  markAvailable,
  type WaitlistRow,
  type WaitlistStore,
} from './waitlist';
import type { SalesFollowUpInsert } from './store-helpers';

function makeRow(overrides: Partial<WaitlistRow> = {}): WaitlistRow {
  return {
    id: 'wait-1',
    account_id: 'acct-1',
    service_name: 'Canva Pro (1 Year)',
    contact_id: 'contact-1',
    status: 'waiting',
    created_at: '2026-12-01T00:00:00.000Z',
    notified_at: null,
    ...overrides,
  };
}

class FakeStore implements WaitlistStore {
  rows: WaitlistRow[] = [];
  conversations = new Map<string, string>();
  inserted: SalesFollowUpInsert[] = [];

  async join(
    accountId: string,
    serviceName: string,
    contactId: string
  ): Promise<{ row: WaitlistRow; alreadyWaiting: boolean }> {
    const existing = this.rows.find(
      (r) =>
        r.account_id === accountId &&
        r.service_name === serviceName &&
        r.contact_id === contactId &&
        r.status === 'waiting'
    );
    if (existing) return { row: existing, alreadyWaiting: true };
    const row = makeRow({
      id: `wait-${this.rows.length + 1}`,
      account_id: accountId,
      service_name: serviceName,
      contact_id: contactId,
    });
    this.rows.push(row);
    return { row, alreadyWaiting: false };
  }

  async listByService(
    accountId: string,
    serviceName?: string
  ): Promise<WaitlistRow[]> {
    return this.rows.filter(
      (r) =>
        r.account_id === accountId &&
        (!serviceName || r.service_name === serviceName)
    );
  }

  async get(id: string, accountId: string): Promise<WaitlistRow | null> {
    return (
      this.rows.find((r) => r.id === id && r.account_id === accountId) ?? null
    );
  }

  async listWaiting(
    accountId: string,
    serviceName: string
  ): Promise<WaitlistRow[]> {
    return this.rows.filter(
      (r) =>
        r.account_id === accountId &&
        r.service_name === serviceName &&
        r.status === 'waiting'
    );
  }

  async markNotified(
    id: string,
    accountId: string,
    notifiedAt: string
  ): Promise<void> {
    const row = this.rows.find(
      (r) => r.id === id && r.account_id === accountId
    );
    if (row) {
      row.status = 'notified';
      row.notified_at = notifiedAt;
    }
  }

  async cancel(id: string, accountId: string): Promise<WaitlistRow | null> {
    const row = this.rows.find(
      (r) => r.id === id && r.account_id === accountId
    );
    if (!row) return null;
    row.status = 'cancelled';
    return row;
  }

  async findConversationId(
    accountId: string,
    contactId: string
  ): Promise<string | null> {
    return this.conversations.get(`${accountId}:${contactId}`) ?? null;
  }

  async insertFollowUp(
    row: SalesFollowUpInsert
  ): Promise<{ id: string } | null> {
    this.inserted.push(row);
    return { id: `fu-${this.inserted.length}` };
  }
}

describe('buildWaitlistAvailableText', () => {
  it('names the service that is back', () => {
    expect(buildWaitlistAvailableText('Canva Pro (1 Year)')).toContain(
      'Canva Pro (1 Year)'
    );
  });
});

describe('joinWaitlist', () => {
  it('creates a waiting row on first join', async () => {
    const store = new FakeStore();
    const result = await joinWaitlist(store, {
      accountId: 'acct-1',
      serviceName: 'Canva Pro (1 Year)',
      contactId: 'contact-1',
    });
    expect(result.alreadyWaiting).toBe(false);
    expect(result.row.status).toBe('waiting');
  });

  it('returns the existing row on a duplicate join, no crash', async () => {
    const store = new FakeStore();
    const first = await joinWaitlist(store, {
      accountId: 'acct-1',
      serviceName: 'Canva Pro (1 Year)',
      contactId: 'contact-1',
    });
    const second = await joinWaitlist(store, {
      accountId: 'acct-1',
      serviceName: 'Canva Pro (1 Year)',
      contactId: 'contact-1',
    });
    expect(second.alreadyWaiting).toBe(true);
    expect(second.row.id).toBe(first.row.id);
    expect(store.rows).toHaveLength(1);
  });

  it('allows re-joining after being notified', async () => {
    const store = new FakeStore();
    await joinWaitlist(store, {
      accountId: 'acct-1',
      serviceName: 'Canva Pro (1 Year)',
      contactId: 'contact-1',
    });
    await store.markNotified('wait-1', 'acct-1', '2026-12-08T00:00:00.000Z');
    const again = await joinWaitlist(store, {
      accountId: 'acct-1',
      serviceName: 'Canva Pro (1 Year)',
      contactId: 'contact-1',
    });
    expect(again.alreadyWaiting).toBe(false);
    expect(store.rows).toHaveLength(2);
  });
});

describe('markAvailable', () => {
  const now = new Date('2026-12-08T00:00:00.000Z');

  it('notifies every waiting contact and flips them to notified', async () => {
    const store = new FakeStore();
    store.rows = [
      makeRow({ id: 'wait-1', contact_id: 'contact-1' }),
      makeRow({ id: 'wait-2', contact_id: 'contact-2' }),
    ];
    store.conversations.set('acct-1:contact-1', 'conv-1');
    store.conversations.set('acct-1:contact-2', 'conv-2');
    const summary = await markAvailable(store, {
      accountId: 'acct-1',
      serviceName: 'Canva Pro (1 Year)',
      now,
    });
    expect(summary).toEqual({ notified: 2, skipped: 0, total: 2 });
    expect(store.inserted).toHaveLength(2);
    expect(store.inserted[0].kind).toBe('waitlist_available');
    expect(store.inserted[0].message_text).toContain('Canva Pro (1 Year)');
    expect(store.inserted[0].scheduled_for).toBe('2026-12-08T00:00:00.000Z');
    expect(store.rows.every((r) => r.status === 'notified')).toBe(true);
    expect(
      store.rows.every((r) => r.notified_at === '2026-12-08T00:00:00.000Z')
    ).toBe(true);
  });

  it('leaves contacts without a conversation waiting (skipped)', async () => {
    const store = new FakeStore();
    store.rows = [makeRow({ id: 'wait-1', contact_id: 'contact-1' })];
    const summary = await markAvailable(store, {
      accountId: 'acct-1',
      serviceName: 'Canva Pro (1 Year)',
      now,
    });
    expect(summary).toEqual({ notified: 0, skipped: 1, total: 1 });
    expect(store.rows[0].status).toBe('waiting');
  });

  it('only notifies waiting rows for that service', async () => {
    const store = new FakeStore();
    store.rows = [
      makeRow({ id: 'wait-1', contact_id: 'contact-1' }),
      makeRow({
        id: 'wait-2',
        contact_id: 'contact-2',
        service_name: 'Other Service',
      }),
      makeRow({
        id: 'wait-3',
        contact_id: 'contact-3',
        status: 'cancelled',
      }),
    ];
    store.conversations.set('acct-1:contact-1', 'conv-1');
    const summary = await markAvailable(store, {
      accountId: 'acct-1',
      serviceName: 'Canva Pro (1 Year)',
      now,
    });
    expect(summary).toEqual({ notified: 1, skipped: 0, total: 1 });
    expect(store.rows[1].status).toBe('waiting');
    expect(store.rows[2].status).toBe('cancelled');
  });
});
