import { describe, it, expect } from 'vitest';
import {
  buildGroupCode,
  buildGroupReadyText,
  groupProgress,
  joinGroupOrder,
  validateGroupOrderInput,
  type GroupBuyingStore,
  type GroupMemberRow,
  type GroupOrderRow,
} from './group-buying';
import type { SalesFollowUpInsert } from './store-helpers';
import { FALLBACK_PRICES } from '@/lib/store-prices';

function makeGroup(overrides: Partial<GroupOrderRow> = {}): GroupOrderRow {
  return {
    id: 'group-1',
    account_id: 'acct-1',
    service_name: 'TikTok 1000 Followers',
    quantity: 1,
    unit_price_rs: 2499,
    threshold: 3,
    discount_pct: 10,
    status: 'open',
    expires_at: null,
    created_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

class FakeStore implements GroupBuyingStore {
  group: GroupOrderRow | null;
  members: GroupMemberRow[] = [];
  conversations = new Map<string, string>();
  inserted: SalesFollowUpInsert[] = [];
  promoCodes: { code: string; discount_value: number; max_uses: number }[] = [];

  constructor(group: GroupOrderRow | null) {
    this.group = group;
  }

  async get(): Promise<GroupOrderRow | null> {
    return this.group;
  }

  async list(): Promise<never[]> {
    return [];
  }

  async create(
    input: Parameters<GroupBuyingStore['create']>[0]
  ): Promise<GroupOrderRow> {
    this.group = makeGroup({ ...input, id: 'group-new' });
    return this.group;
  }

  async listMembers(): Promise<GroupMemberRow[]> {
    return this.members;
  }

  async countMembers(): Promise<number> {
    return this.members.length;
  }

  async addMember(
    _groupOrderId: string,
    contactId: string
  ): Promise<{ alreadyJoined: boolean }> {
    if (this.members.some((m) => m.contact_id === contactId)) {
      return { alreadyJoined: true };
    }
    this.members.push({
      contact_id: contactId,
      order_id: null,
      joined_at: new Date().toISOString(),
    });
    return { alreadyJoined: false };
  }

  async markCompleted(): Promise<void> {
    if (this.group) this.group.status = 'completed';
  }

  async createPromoCode(input: {
    account_id: string;
    code: string;
    discount_value: number;
    expires_at: string;
    max_uses: number;
  }): Promise<{ id: string; code: string }> {
    this.promoCodes.push({
      code: input.code,
      discount_value: input.discount_value,
      max_uses: input.max_uses,
    });
    return { id: `promo-${this.promoCodes.length}`, code: input.code };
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

describe('groupProgress', () => {
  it('counts remaining members until the threshold', () => {
    expect(groupProgress(1, 3)).toEqual({
      count: 1,
      threshold: 3,
      remaining: 2,
      reached: false,
    });
  });

  it('reports reached at the threshold and never goes negative', () => {
    expect(groupProgress(3, 3).reached).toBe(true);
    expect(groupProgress(5, 3)).toEqual({
      count: 5,
      threshold: 3,
      remaining: 0,
      reached: true,
    });
  });
});

describe('buildGroupCode', () => {
  it('is GROUP- plus 6 uppercase hex chars', () => {
    expect(buildGroupCode()).toMatch(/^GROUP-[0-9A-F]{6}$/);
    expect(buildGroupCode()).not.toBe(buildGroupCode());
  });
});

describe('buildGroupReadyText', () => {
  it('includes the service, discount and code', () => {
    const text = buildGroupReadyText(
      'TikTok 1000 Followers',
      10,
      'GROUP-ABC123'
    );
    expect(text).toContain('TikTok 1000 Followers');
    expect(text).toContain('10%');
    expect(text).toContain('GROUP-ABC123');
  });

  it('has a code-free variant for a 0% discount', () => {
    const text = buildGroupReadyText('TikTok 1000 Followers', 0, null);
    expect(text).toContain('TikTok 1000 Followers');
    expect(text).not.toContain('GROUP-');
  });
});

describe('validateGroupOrderInput', () => {
  const base = {
    service_name: 'TikTok 1000 Followers',
    unit_price_rs: 2499,
    threshold: 3,
  };

  it('accepts a verified service at a verified tier', () => {
    const result = validateGroupOrderInput(base, FALLBACK_PRICES);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.values.quantity).toBe(1);
      expect(result.values.discount_pct).toBe(10);
      expect(result.values.expires_at).toBeNull();
    }
  });

  it('rejects threshold 1 and below, and a discount over 100', () => {
    expect(
      validateGroupOrderInput({ ...base, threshold: 1 }, FALLBACK_PRICES).ok
    ).toBe(false);
    expect(
      validateGroupOrderInput({ ...base, discount_pct: 101 }, FALLBACK_PRICES)
        .ok
    ).toBe(false);
  });

  it('rejects an unknown service and a non-tier price', () => {
    expect(
      validateGroupOrderInput(
        { ...base, service_name: 'Netflix Premium' },
        FALLBACK_PRICES
      ).ok
    ).toBe(false);
    expect(
      validateGroupOrderInput({ ...base, unit_price_rs: 100 }, FALLBACK_PRICES)
        .ok
    ).toBe(false);
  });
});

describe('joinGroupOrder', () => {
  const now = new Date('2026-12-08T00:00:00.000Z');

  it('joins below the threshold without completing', async () => {
    const store = new FakeStore(makeGroup());
    const result = await joinGroupOrder(store, {
      groupOrderId: 'group-1',
      contactId: 'contact-1',
      now,
    });
    expect(result).toMatchObject({
      ok: true,
      completed: false,
      memberCount: 1,
    });
    expect(store.promoCodes).toHaveLength(0);
    expect(store.inserted).toHaveLength(0);
    expect(store.group?.status).toBe('open');
  });

  it('completes at the threshold: promo code + a follow-up per member', async () => {
    const store = new FakeStore(makeGroup());
    store.members = [
      {
        contact_id: 'contact-1',
        order_id: null,
        joined_at: '2026-12-01T00:00:00.000Z',
      },
      {
        contact_id: 'contact-2',
        order_id: null,
        joined_at: '2026-12-02T00:00:00.000Z',
      },
    ];
    store.conversations.set('acct-1:contact-1', 'conv-1');
    store.conversations.set('acct-1:contact-2', 'conv-2');
    store.conversations.set('acct-1:contact-3', 'conv-3');
    const result = await joinGroupOrder(store, {
      groupOrderId: 'group-1',
      contactId: 'contact-3',
      now,
    });
    expect(result.ok).toBe(true);
    if (result.ok && result.completed) {
      expect(result.completed).toBe(true);
      expect(result.memberCount).toBe(3);
      expect(result.promoCode).toMatch(/^GROUP-[0-9A-F]{6}$/);
      expect(result.notified).toBe(3);
      expect(result.skipped).toBe(0);
    }
    expect(store.promoCodes).toHaveLength(1);
    expect(store.promoCodes[0].discount_value).toBe(10);
    expect(store.promoCodes[0].max_uses).toBe(3);
    expect(store.group?.status).toBe('completed');
    expect(store.inserted).toHaveLength(3);
    expect(store.inserted[0].kind).toBe('group_buy_ready');
    expect(store.inserted[0].message_text).toContain('GROUP-');
  });

  it('counts members without a conversation as skipped, not failed', async () => {
    const store = new FakeStore(makeGroup({ threshold: 2 }));
    store.members = [
      {
        contact_id: 'contact-1',
        order_id: null,
        joined_at: '2026-12-01T00:00:00.000Z',
      },
    ];
    store.conversations.set('acct-1:contact-2', 'conv-2');
    const result = await joinGroupOrder(store, {
      groupOrderId: 'group-1',
      contactId: 'contact-2',
      now,
    });
    expect(result.ok).toBe(true);
    if (result.ok && result.completed) {
      expect(result.completed).toBe(true);
      expect(result.notified).toBe(1);
      expect(result.skipped).toBe(1);
    }
  });

  it('rejects a duplicate join without crashing', async () => {
    const store = new FakeStore(makeGroup());
    await joinGroupOrder(store, {
      groupOrderId: 'group-1',
      contactId: 'contact-1',
      now,
    });
    const result = await joinGroupOrder(store, {
      groupOrderId: 'group-1',
      contactId: 'contact-1',
      now,
    });
    expect(result).toEqual({ ok: false, reason: 'already_joined' });
    expect(store.members).toHaveLength(1);
  });

  it('rejects a closed group, an expired group and a missing group', async () => {
    const closed = new FakeStore(makeGroup({ status: 'completed' }));
    expect(
      await joinGroupOrder(closed, {
        groupOrderId: 'group-1',
        contactId: 'contact-1',
        now,
      })
    ).toEqual({ ok: false, reason: 'not_open' });

    const expired = new FakeStore(
      makeGroup({ expires_at: '2026-12-01T00:00:00.000Z' })
    );
    expect(
      await joinGroupOrder(expired, {
        groupOrderId: 'group-1',
        contactId: 'contact-1',
        now,
      })
    ).toEqual({ ok: false, reason: 'expired' });

    const missing = new FakeStore(null);
    expect(
      await joinGroupOrder(missing, {
        groupOrderId: 'group-1',
        contactId: 'contact-1',
        now,
      })
    ).toEqual({ ok: false, reason: 'not_found' });
  });

  it('never creates an order for a member', async () => {
    const store = new FakeStore(makeGroup({ threshold: 1 + 1 }));
    store.members = [
      {
        contact_id: 'contact-1',
        order_id: null,
        joined_at: '2026-12-01T00:00:00.000Z',
      },
    ];
    store.conversations.set('acct-1:contact-1', 'conv-1');
    store.conversations.set('acct-1:contact-2', 'conv-2');
    await joinGroupOrder(store, {
      groupOrderId: 'group-1',
      contactId: 'contact-2',
      now,
    });
    expect(store.members.every((m) => m.order_id === null)).toBe(true);
  });
});
