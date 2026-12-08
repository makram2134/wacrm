import { describe, it, expect } from 'vitest';
import type {
  PaymentAlert,
  PaymentAlertInput,
  PaymentProof,
  PaymentProofInput,
  PaymentProofsStore,
  PriorProof,
} from './proofs-store';

// In-memory fake store — no Supabase. Same pattern as the spam
// store test: the webhook handler is exercised against this fake,
// and the Supabase adapter behind the same interface is a thin
// pass-through (its missing-table tolerance rides on
// `isMissingTableError`, unit-tested in `../sales/db.test.ts`).
function createFakeStore(): PaymentProofsStore & {
  proofs: Map<string, PaymentProof>;
  alerts: PaymentAlert[];
} {
  const fake: PaymentProofsStore & {
    proofs: Map<string, PaymentProof>;
    alerts: PaymentAlert[];
  } = {
    proofs: new Map<string, PaymentProof>(),
    alerts: [],
    async upsertProof(input: PaymentProofInput) {
      const proof: PaymentProof = {
        id: `proof-${input.message_id}`,
        created_at: '2026-12-08T00:00:00.000Z',
        ...input,
      };
      fake.proofs.set(input.message_id, proof);
      return proof;
    },
    async findProofByMessageId(messageId: string) {
      return fake.proofs.get(messageId) ?? null;
    },
    async findProofsByImageHash(accountId: string, sha256: string | null) {
      if (!sha256) return [];
      const priors: PriorProof[] = [];
      for (const proof of fake.proofs.values()) {
        if (proof.account_id === accountId && proof.image_sha256 === sha256) {
          priors.push({
            order_id: proof.order_id,
            message_id: proof.message_id,
          });
        }
      }
      return priors;
    },
    async insertAlert(input: PaymentAlertInput) {
      const alert: PaymentAlert = {
        id: `alert-${fake.alerts.length + 1}`,
        status: 'open',
        created_at: '2026-12-08T00:00:00.000Z',
        ...input,
      };
      fake.alerts.push(alert);
      return alert;
    },
    async listOpenAlerts(accountId: string) {
      return fake.alerts.filter(
        (a) => a.account_id === accountId && a.status === 'open'
      );
    },
  };
  return fake;
}

function proofInput(
  overrides: Partial<PaymentProofInput> = {}
): PaymentProofInput {
  return {
    account_id: 'account-1',
    order_id: 'order-1',
    message_id: 'msg-1',
    conversation_id: 'conv-1',
    contact_id: 'contact-1',
    classification: 'payment_proof',
    amount_rs: 150,
    sender_number: '03211234567',
    sender_name: 'Ali',
    image_sha256: 'abc123',
    image_bytes: 1234,
    vision_status: 'done',
    vision_error: null,
    matched: true,
    ...overrides,
  };
}

describe('fake PaymentProofsStore (interface contract)', () => {
  it('upserts by message_id and finds the proof back', async () => {
    const store = createFakeStore();
    const proof = await store.upsertProof(proofInput());
    expect(proof?.message_id).toBe('msg-1');
    expect(await store.findProofByMessageId('msg-1')).toEqual(proof);
    expect(await store.findProofByMessageId('msg-missing')).toBeNull();
  });

  it('upserting the same message_id overwrites instead of duplicating', async () => {
    const store = createFakeStore();
    await store.upsertProof(proofInput({ amount_rs: 150 }));
    await store.upsertProof(proofInput({ amount_rs: 200, matched: false }));
    expect(store.proofs.size).toBe(1);
    expect((await store.findProofByMessageId('msg-1'))?.amount_rs).toBe(200);
  });

  it('findProofsByImageHash returns priors scoped to the account', async () => {
    const store = createFakeStore();
    await store.upsertProof(proofInput({ message_id: 'msg-1' }));
    await store.upsertProof(
      proofInput({ message_id: 'msg-2', order_id: 'order-2' })
    );
    await store.upsertProof(
      proofInput({
        message_id: 'msg-3',
        account_id: 'account-2',
        order_id: 'order-9',
      })
    );
    expect(await store.findProofsByImageHash('account-1', 'abc123')).toEqual([
      { order_id: 'order-1', message_id: 'msg-1' },
      { order_id: 'order-2', message_id: 'msg-2' },
    ]);
    expect(await store.findProofsByImageHash('account-1', null)).toEqual([]);
    expect(await store.findProofsByImageHash('account-1', 'nope')).toEqual([]);
  });

  it('inserts alerts and lists the open ones for the account', async () => {
    const store = createFakeStore();
    await store.insertAlert({
      account_id: 'account-1',
      order_id: 'order-1',
      message_id: 'msg-1',
      alert_type: 'amount_mismatch',
      detail:
        'Screenshot amount Rs 200 does not match the order amount due Rs 150.',
    });
    await store.insertAlert({
      account_id: 'account-2',
      order_id: null,
      message_id: 'msg-9',
      alert_type: 'duplicate_screenshot',
      detail:
        'This screenshot was already used as payment proof for another order.',
    });
    const open = await store.listOpenAlerts('account-1');
    expect(open).toHaveLength(1);
    expect(open[0].alert_type).toBe('amount_mismatch');
    expect(await store.listOpenAlerts('account-3')).toEqual([]);
  });
});
