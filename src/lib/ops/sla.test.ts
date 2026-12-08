import { describe, it, expect } from 'vitest';

import {
  evaluateSla,
  type SlaConversationInput,
  type SlaMessageInput,
} from './sla';

const NOW = new Date('2026-12-08T12:00:00Z');
const TARGET = 60;

function conversation(
  overrides: Partial<SlaConversationInput> & { id: string }
): SlaConversationInput {
  return {
    contact_id: 'contact-1',
    contact_name: 'Ayesha',
    status: 'open',
    created_at: '2026-12-08T09:00:00Z',
    ...overrides,
  };
}

function msg(
  conversationId: string,
  sender: SlaMessageInput['sender_type'],
  createdAt: string
): SlaMessageInput {
  return {
    conversation_id: conversationId,
    sender_type: sender,
    created_at: createdAt,
  };
}

describe('evaluateSla', () => {
  it('returns no breach when the first reply is within target', () => {
    const breaches = evaluateSla(
      [conversation({ id: 'c1' })],
      [
        msg('c1', 'customer', '2026-12-08T10:00:00Z'),
        msg('c1', 'agent', '2026-12-08T10:30:00Z'),
      ],
      TARGET,
      NOW
    );
    expect(breaches).toEqual([]);
  });

  it('flags a still-waiting chat past the target', () => {
    const breaches = evaluateSla(
      [conversation({ id: 'c1' })],
      [msg('c1', 'customer', '2026-12-08T10:00:00Z')],
      TARGET,
      NOW
    );
    expect(breaches).toHaveLength(1);
    expect(breaches[0]).toMatchObject({
      conversation_id: 'c1',
      contact_name: 'Ayesha',
      first_customer_message_at: '2026-12-08T10:00:00Z',
      first_response_at: null,
      waited_minutes: 120,
      target_minutes: 60,
      state: 'waiting',
    });
  });

  it('does not flag a still-waiting chat inside the target', () => {
    const breaches = evaluateSla(
      [conversation({ id: 'c1' })],
      [msg('c1', 'customer', '2026-12-08T11:30:00Z')],
      TARGET,
      NOW
    );
    expect(breaches).toEqual([]);
  });

  it('flags a reply that arrived after the target as answered_late', () => {
    const breaches = evaluateSla(
      [conversation({ id: 'c1' })],
      [
        msg('c1', 'customer', '2026-12-08T09:00:00Z'),
        msg('c1', 'agent', '2026-12-08T11:00:00Z'),
      ],
      TARGET,
      NOW
    );
    expect(breaches).toHaveLength(1);
    expect(breaches[0]).toMatchObject({
      waited_minutes: 120,
      first_response_at: '2026-12-08T11:00:00.000Z',
      state: 'answered_late',
    });
  });

  it('counts a bot reply as a first response', () => {
    const breaches = evaluateSla(
      [conversation({ id: 'c1' })],
      [
        msg('c1', 'customer', '2026-12-08T10:00:00Z'),
        msg('c1', 'bot', '2026-12-08T10:05:00Z'),
      ],
      TARGET,
      NOW
    );
    expect(breaches).toEqual([]);
  });

  it('measures from the first message of the unanswered run, not the last', () => {
    const breaches = evaluateSla(
      [conversation({ id: 'c1' })],
      [
        msg('c1', 'customer', '2026-12-08T10:00:00Z'),
        msg('c1', 'customer', '2026-12-08T11:30:00Z'),
      ],
      TARGET,
      NOW
    );
    expect(breaches[0]?.waited_minutes).toBe(120);
    expect(breaches[0]?.first_customer_message_at).toBe('2026-12-08T10:00:00Z');
  });

  it('starts a fresh run after a reply and keeps the worst breach per chat', () => {
    const breaches = evaluateSla(
      [conversation({ id: 'c1' })],
      [
        msg('c1', 'customer', '2026-12-08T08:00:00Z'),
        msg('c1', 'agent', '2026-12-08T08:30:00Z'),
        msg('c1', 'customer', '2026-12-08T09:00:00Z'),
        // No reply to the second run: waiting 180 minutes.
      ],
      TARGET,
      NOW
    );
    expect(breaches).toHaveLength(1);
    expect(breaches[0]?.waited_minutes).toBe(180);
    expect(breaches[0]?.state).toBe('waiting');
  });

  it('treats exactly the target as not breached', () => {
    const breaches = evaluateSla(
      [conversation({ id: 'c1' })],
      [
        msg('c1', 'customer', '2026-12-08T10:00:00Z'),
        msg('c1', 'agent', '2026-12-08T11:00:00Z'),
      ],
      TARGET,
      NOW
    );
    expect(breaches).toEqual([]);
  });

  it('skips closed chats and chats with no customer message', () => {
    const breaches = evaluateSla(
      [
        conversation({ id: 'closed', status: 'closed' }),
        conversation({ id: 'no-customer' }),
      ],
      [
        msg('closed', 'customer', '2026-12-08T09:00:00Z'),
        msg('no-customer', 'agent', '2026-12-08T09:00:00Z'),
      ],
      TARGET,
      NOW
    );
    expect(breaches).toEqual([]);
  });

  it('sorts breaches worst first', () => {
    const breaches = evaluateSla(
      [conversation({ id: 'c1' }), conversation({ id: 'c2' })],
      [
        msg('c1', 'customer', '2026-12-08T10:30:00Z'),
        msg('c2', 'customer', '2026-12-08T09:00:00Z'),
      ],
      TARGET,
      NOW
    );
    expect(breaches.map((b) => b.conversation_id)).toEqual(['c2', 'c1']);
  });
});
