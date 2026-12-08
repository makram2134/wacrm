import { describe, it, expect, vi } from 'vitest';

import {
  isPaymentConfirmation,
  processDueScheduledMessages,
  selectDueScheduledMessages,
  validateScheduledMessage,
  type ScheduledMessageRow,
  type ScheduledMessagesDb,
} from './scheduled-messages';

const NOW = new Date('2026-12-08T20:00:00Z').getTime();
const iso = (ms: number): string => new Date(ms).toISOString();

function row(overrides: Partial<ScheduledMessageRow> = {}): ScheduledMessageRow {
  return {
    id: 'sm-1',
    account_id: 'acc-1',
    conversation_id: 'conv-1',
    contact_id: 'contact-1',
    body: 'Hello, your order update is here.',
    scheduled_at: iso(NOW - 60_000),
    status: 'draft',
    sent_at: null,
    created_at: iso(NOW - 3600_000),
    ...overrides,
  };
}

function fakeDb(due: ScheduledMessageRow[]): {
  db: ScheduledMessagesDb;
  updated: Array<{ id: string; patch: unknown }>;
} {
  const updated: Array<{ id: string; patch: unknown }> = [];
  const db: ScheduledMessagesDb = {
    listDue: async () => due,
    getConversationContext: async () => ({
      contact_id: 'contact-1',
      last_inbound_at: iso(NOW - 3600_000),
      is_blocked: false,
    }),
    getAccountOwnerUserId: async () => 'user-1',
    insertScheduledMessage: async () => ({ id: 'sm-new' }),
    listScheduledMessages: async () => due,
    updateScheduledMessage: async (id, patch) => {
      updated.push({ id, patch });
    },
  };
  return { db, updated };
}

describe('validateScheduledMessage', () => {
  it('accepts a future schedule', () => {
    expect(
      validateScheduledMessage('Hi', iso(NOW + 3600_000), NOW),
    ).toBeNull();
  });

  it('rejects empty body, over-long body, missing/invalid/past time', () => {
    expect(validateScheduledMessage('', iso(NOW + 1000), NOW)).toBe(
      'body_required',
    );
    expect(validateScheduledMessage('x'.repeat(4097), iso(NOW + 1000), NOW)).toBe(
      'body_too_long',
    );
    expect(validateScheduledMessage('Hi', '', NOW)).toBe('scheduled_at_required');
    expect(validateScheduledMessage('Hi', 'not-a-date', NOW)).toBe(
      'scheduled_at_invalid',
    );
    expect(validateScheduledMessage('Hi', iso(NOW - 3600_000), NOW)).toBe(
      'scheduled_at_past',
    );
  });
});

describe('isPaymentConfirmation', () => {
  it('matches the payment-confirmation phrasings', () => {
    expect(isPaymentConfirmation('payment kar di hai')).toBe(true);
    expect(isPaymentConfirmation('screenshot bhej di')).toBe(true);
    expect(isPaymentConfirmation('amount sent')).toBe(true);
  });

  it('does not match ordinary scheduled text', () => {
    expect(isPaymentConfirmation('Hello, your order update is here.')).toBe(
      false,
    );
    expect(isPaymentConfirmation('Payment methods kya hain?')).toBe(false);
  });
});

describe('selectDueScheduledMessages', () => {
  it('picks drafts whose time arrived, oldest first, capped', () => {
    const rows = [
      row({ id: 'a', scheduled_at: iso(NOW - 1000) }),
      row({ id: 'b', scheduled_at: iso(NOW + 1000) }),
      row({ id: 'c', scheduled_at: iso(NOW - 5000), status: 'sent' }),
      row({ id: 'd', scheduled_at: iso(NOW - 2000) }),
    ];
    expect(selectDueScheduledMessages(rows, NOW).map((r) => r.id)).toEqual([
      'd',
      'a',
    ]);
    expect(selectDueScheduledMessages(rows, NOW, 1).map((r) => r.id)).toEqual([
      'd',
    ]);
  });
});

describe('processDueScheduledMessages', () => {
  it('sends inside the 24h window and marks sent', async () => {
    const sender = vi.fn(async () => ({ whatsapp_message_id: 'wamid-1' }));
    const { db, updated } = fakeDb([row()]);
    const summary = await processDueScheduledMessages(db, sender, NOW);
    expect(summary).toEqual({ sent: 1, queued: 0, skipped: 0, skippedReasons: {} });
    expect(sender).toHaveBeenCalledTimes(1);
    expect(updated).toEqual([
      { id: 'sm-1', patch: { status: 'sent', sent_at: iso(NOW) } },
    ]);
  });

  it('queues outside the window — leaves the row draft, never sends', async () => {
    const sender = vi.fn(async () => ({ whatsapp_message_id: 'wamid-1' }));
    const { db, updated } = fakeDb([row()]);
    db.getConversationContext = async () => ({
      contact_id: 'contact-1',
      last_inbound_at: iso(NOW - 25 * 3600_000),
      is_blocked: false,
    });
    const summary = await processDueScheduledMessages(db, sender, NOW);
    expect(summary).toEqual({ sent: 0, queued: 1, skipped: 0, skippedReasons: {} });
    expect(sender).not.toHaveBeenCalled();
    expect(updated).toEqual([]);
  });

  it('never sends and never reclassifies a payment-confirmation body', async () => {
    const sender = vi.fn(async () => ({ whatsapp_message_id: 'wamid-1' }));
    const { db, updated } = fakeDb([
      row({ body: 'payment kar di hai, screenshot attached' }),
    ]);
    const summary = await processDueScheduledMessages(db, sender, NOW);
    expect(summary.skipped).toBe(1);
    expect(summary.skippedReasons).toEqual({ payment_confirmation: 1 });
    expect(sender).not.toHaveBeenCalled();
    expect(updated).toEqual([]);
  });

  it('cancels for a blocked contact and marks failed on send error', async () => {
    const sender = vi.fn(async () => {
      throw new Error('meta down');
    });
    const { db, updated } = fakeDb([
      row({ id: 'blocked', body: 'Hi there' }),
      row({ id: 'failing', body: 'Hi again' }),
    ]);
    let calls = 0;
    db.getConversationContext = async () => {
      calls += 1;
      return calls === 1
        ? { contact_id: 'contact-1', last_inbound_at: iso(NOW - 1000), is_blocked: true }
        : { contact_id: 'contact-1', last_inbound_at: iso(NOW - 1000), is_blocked: false };
    };
    const summary = await processDueScheduledMessages(db, sender, NOW);
    expect(summary.sent).toBe(0);
    expect(summary.skippedReasons).toEqual({ blocked: 1, send_error: 1 });
    expect(updated).toEqual([
      { id: 'blocked', patch: { status: 'cancelled' } },
      { id: 'failing', patch: { status: 'failed' } },
    ]);
  });
});
