import { describe, expect, it } from 'vitest';
import {
  deriveChatLabel,
  isChatAwaitingReply,
  type ChatLabelInput,
} from './chat-labels';

const NOW = new Date('2026-12-10T09:00:00Z').getTime();
const RECENT = '2026-12-09T09:00:00Z';
const OLD = '2026-11-01T09:00:00Z';

function input(overrides: Partial<ChatLabelInput> = {}): ChatLabelInput {
  return {
    conversation: {
      status: 'open',
      created_at: RECENT,
      last_inbound_at: '2026-12-10T08:00:00Z',
      last_reply_at: '2026-12-10T08:30:00Z',
      contact: { created_at: RECENT },
    },
    orders: [],
    deals: [],
    now: NOW,
    ...overrides,
  };
}

describe('deriveChatLabel', () => {
  it('VERIFIED for a delivered order', () => {
    expect(deriveChatLabel(input({ orders: [{ status: 'delivered' }] }))).toBe(
      'verified'
    );
  });

  it('VERIFIED for a won deal', () => {
    expect(deriveChatLabel(input({ deals: [{ status: 'won' }] }))).toBe(
      'verified'
    );
  });

  it('VERIFIED outranks PROCESSING when a second order is still open', () => {
    expect(
      deriveChatLabel(
        input({
          orders: [{ status: 'delivered' }, { status: 'order_placed' }],
        })
      )
    ).toBe('verified');
  });

  it('PROCESSING for an open order (order_placed / payment_done)', () => {
    expect(
      deriveChatLabel(input({ orders: [{ status: 'order_placed' }] }))
    ).toBe('processing');
    expect(
      deriveChatLabel(input({ orders: [{ status: 'payment_done' }] }))
    ).toBe('processing');
  });

  it('PROCESSING for an open deal', () => {
    expect(deriveChatLabel(input({ deals: [{ status: 'open' }] }))).toBe(
      'processing'
    );
  });

  it('cancelled orders and lost deals do not make PROCESSING', () => {
    expect(
      deriveChatLabel(
        input({
          orders: [{ status: 'cancelled' }],
          deals: [{ status: 'lost' }],
          conversation: {
            status: 'open',
            created_at: OLD,
            last_inbound_at: '2026-12-10T08:00:00Z',
            last_reply_at: '2026-12-10T08:30:00Z',
            contact: { created_at: OLD },
          },
        })
      )
    ).toBeNull();
  });

  it('PENDING when the customer is waiting for our reply', () => {
    expect(
      deriveChatLabel(
        input({
          conversation: {
            status: 'open',
            created_at: OLD,
            last_inbound_at: '2026-12-10T08:00:00Z',
            last_reply_at: '2026-12-10T07:00:00Z',
            contact: { created_at: OLD },
          },
        })
      )
    ).toBe('pending');
  });

  it('PENDING when an order needs owner review', () => {
    expect(
      deriveChatLabel(
        input({
          orders: [{ status: 'order_placed', needs_review: true }],
        })
      )
    ).toBe('processing');
    // needs_review on its own (no open order — e.g. a cancelled
    // order flagged for review) still surfaces as PENDING.
    expect(
      deriveChatLabel(
        input({
          orders: [{ status: 'cancelled', needs_review: true }],
          conversation: {
            status: 'open',
            created_at: OLD,
            last_inbound_at: '2026-12-10T08:00:00Z',
            last_reply_at: '2026-12-10T08:30:00Z',
            contact: { created_at: OLD },
          },
        })
      )
    ).toBe('pending');
  });

  it('NEW CUSTOMER for a recent contact with no orders or deals', () => {
    expect(deriveChatLabel(input())).toBe('new_customer');
  });

  it('not NEW CUSTOMER once the contact is older than 7 days', () => {
    expect(
      deriveChatLabel(
        input({
          conversation: {
            status: 'open',
            created_at: OLD,
            last_inbound_at: '2026-12-10T08:00:00Z',
            last_reply_at: '2026-12-10T08:30:00Z',
            contact: { created_at: OLD },
          },
        })
      )
    ).toBeNull();
  });

  it('falls back to the conversation date when the contact date is missing', () => {
    expect(
      deriveChatLabel(
        input({
          conversation: {
            status: 'open',
            created_at: RECENT,
            last_inbound_at: '2026-12-10T08:00:00Z',
            last_reply_at: '2026-12-10T08:30:00Z',
            contact: null,
          },
        })
      )
    ).toBe('new_customer');
  });
});

describe('isChatAwaitingReply', () => {
  it('true when never replied, false when replied after the inbound, false when closed', () => {
    const base = {
      status: 'open' as const,
      last_inbound_at: '2026-12-10T08:00:00Z',
      last_reply_at: null,
    };
    expect(isChatAwaitingReply(base)).toBe(true);
    expect(
      isChatAwaitingReply({ ...base, last_reply_at: '2026-12-10T08:30:00Z' })
    ).toBe(false);
    expect(isChatAwaitingReply({ ...base, status: 'closed' })).toBe(false);
    expect(isChatAwaitingReply({ ...base, last_inbound_at: null })).toBe(false);
  });
});
