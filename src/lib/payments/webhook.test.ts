import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AiConfig } from '../ai/types';
import {
  handlePaymentImageAnalysis,
  orderAmountDueRs,
  type PaymentImageOpenOrder,
} from './webhook';
import type {
  PaymentAlert,
  PaymentAlertInput,
  PaymentProof,
  PaymentProofInput,
  PaymentProofsStore,
  PriorProof,
} from './proofs-store';

// In-memory fake store — no Supabase (same pattern as
// `proofs-store.test.ts` and the spam store test).
function createFakeStore(
  overrides: Partial<PaymentProofsStore> = {}
): PaymentProofsStore & {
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
    ...overrides,
  };
  return fake;
}

function geminiConfig(): AiConfig {
  return {
    provider: 'openai_compatible',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    apiKey: 'key-1',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 0,
    handoffAgentId: null,
    embeddingsApiKey: null,
  };
}

function nonGeminiConfig(): AiConfig {
  return { ...geminiConfig(), provider: 'openai', baseUrl: null };
}

function openOrder(
  overrides: Partial<PaymentImageOpenOrder> = {}
): PaymentImageOpenOrder {
  return { id: 'order-1', total_rs: 150, discount_rs: 0, ...overrides };
}

const IMAGE_URL =
  'https://example.supabase.co/storage/v1/object/public/flow-media/receipt.jpg';

describe('orderAmountDueRs', () => {
  it('is total minus discount', () => {
    expect(orderAmountDueRs({ id: 'o', total_rs: 500, discount_rs: 50 })).toBe(
      450
    );
    expect(orderAmountDueRs({ id: 'o', total_rs: 150 })).toBe(150);
  });
});

describe('handlePaymentImageAnalysis', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function imageResponse(bytes: Uint8Array): Response {
    return new Response(bytes as unknown as BodyInit, {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg' },
    });
  }

  function geminiResponse(text: string): Response {
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text }] } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  /** Image bytes for the hash fetch + vision's own download, then the Gemini reply. */
  function stubVisionFlow(
    visionJson: string,
    imageBytes = new Uint8Array([1, 2, 3, 4])
  ) {
    fetchMock.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('generateContent')) {
        return geminiResponse(visionJson);
      }
      return imageResponse(imageBytes);
    });
  }

  function baseInput(
    overrides: Record<string, unknown> = {}
  ): Parameters<typeof handlePaymentImageAnalysis>[2] {
    return {
      accountId: 'account-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      messageId: 'msg-1',
      imageUrl: IMAGE_URL,
      mimeType: 'image/jpeg',
      openOrder: openOrder(),
      contactPhone: '+923211234567',
      ...overrides,
    };
  }

  it('records a matching payment proof with no alerts', async () => {
    const store = createFakeStore();
    stubVisionFlow(
      '{"amount_rs": 150, "sender_number": "03211234567", "sender_name": "Ali", "is_payment_screenshot": true}'
    );

    const proof = await handlePaymentImageAnalysis(
      store,
      geminiConfig(),
      baseInput()
    );

    expect(proof).not.toBeNull();
    expect(proof?.classification).toBe('payment_proof');
    expect(proof?.vision_status).toBe('done');
    expect(proof?.amount_rs).toBe(150);
    expect(proof?.sender_number).toBe('03211234567');
    expect(proof?.sender_name).toBe('Ali');
    expect(proof?.matched).toBe(true);
    expect(proof?.image_sha256).toBeTruthy();
    expect(proof?.image_bytes).toBe(4);
    expect(store.alerts).toEqual([]);
  });

  it('records the proof with vision unavailable on a non-Gemini provider', async () => {
    const store = createFakeStore();
    // Only the hash fetch runs — vision never fires.
    fetchMock.mockResolvedValueOnce(imageResponse(new Uint8Array([5, 6, 7])));

    const proof = await handlePaymentImageAnalysis(
      store,
      nonGeminiConfig(),
      baseInput()
    );

    expect(proof?.classification).toBe('unknown');
    expect(proof?.vision_status).toBe('unavailable');
    expect(proof?.amount_rs).toBeNull();
    expect(proof?.matched).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.alerts).toEqual([]);
  });

  it('records the proof with vision unavailable when there is no AI config', async () => {
    const store = createFakeStore();
    fetchMock.mockResolvedValueOnce(imageResponse(new Uint8Array([5, 6, 7])));

    const proof = await handlePaymentImageAnalysis(store, null, baseInput());

    expect(proof?.vision_status).toBe('unavailable');
    expect(proof?.classification).toBe('unknown');
  });

  it('records a failed-vision proof when Gemini errors', async () => {
    const store = createFakeStore();
    fetchMock.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('generateContent')) {
        return new Response(JSON.stringify({ error: { message: 'bad key' } }), {
          status: 400,
        });
      }
      return imageResponse(new Uint8Array([1, 2, 3, 4]));
    });

    const proof = await handlePaymentImageAnalysis(
      store,
      geminiConfig(),
      baseInput()
    );

    expect(proof?.vision_status).toBe('failed');
    expect(proof?.vision_error).toBeTruthy();
    expect(proof?.classification).toBe('unknown');
    expect(proof?.matched).toBe(false);
  });

  it('still records a proof row when the image download fails', async () => {
    const store = createFakeStore();
    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 404 }));

    const proof = await handlePaymentImageAnalysis(
      store,
      geminiConfig(),
      baseInput()
    );

    expect(proof).not.toBeNull();
    expect(proof?.classification).toBe('unknown');
    expect(proof?.vision_status).toBe('failed');
    expect(proof?.image_sha256).toBeNull();
    expect(proof?.image_bytes).toBeNull();
  });

  it('raises an amount_mismatch alert (and only that) on a wrong amount', async () => {
    const store = createFakeStore();
    stubVisionFlow(
      '{"amount_rs": 200, "sender_number": "03211234567", "sender_name": "Ali", "is_payment_screenshot": true}'
    );

    const proof = await handlePaymentImageAnalysis(
      store,
      geminiConfig(),
      baseInput()
    );

    expect(proof?.matched).toBe(false);
    expect(store.alerts.map((a) => a.alert_type)).toEqual(['amount_mismatch']);
  });

  it('raises a sender_mismatch alert on a different sender number', async () => {
    const store = createFakeStore();
    stubVisionFlow(
      '{"amount_rs": 150, "sender_number": "03009876543", "sender_name": "Someone Else", "is_payment_screenshot": true}'
    );

    await handlePaymentImageAnalysis(store, geminiConfig(), baseInput());

    expect(store.alerts.map((a) => a.alert_type)).toEqual(['sender_mismatch']);
  });

  it('raises duplicate + fake_suspect alerts when the screenshot was reused and the amount mismatches', async () => {
    const store = createFakeStore();
    // A prior proof on another order with the same image bytes.
    await store.upsertProof({
      account_id: 'account-1',
      order_id: 'order-2',
      message_id: 'msg-old',
      conversation_id: 'conv-9',
      contact_id: 'contact-9',
      classification: 'payment_proof',
      amount_rs: 150,
      sender_number: '03211234567',
      sender_name: 'Ali',
      image_sha256:
        '9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a',
      image_bytes: 4,
      vision_status: 'done',
      vision_error: null,
      matched: true,
    });
    stubVisionFlow(
      '{"amount_rs": 200, "sender_number": "03211234567", "sender_name": "Ali", "is_payment_screenshot": true}'
    );

    await handlePaymentImageAnalysis(store, geminiConfig(), baseInput());

    // Failed checks: not_duplicate + amount_matches = 2 → suspect alert too.
    expect(store.alerts.map((a) => a.alert_type)).toEqual([
      'duplicate_screenshot',
      'amount_mismatch',
      'fake_screenshot_suspect',
    ]);
  });

  it('does not flag a same-order re-send as a duplicate', async () => {
    const store = createFakeStore();
    await store.upsertProof({
      account_id: 'account-1',
      order_id: 'order-1',
      message_id: 'msg-old',
      conversation_id: 'conv-1',
      contact_id: 'contact-1',
      classification: 'payment_proof',
      amount_rs: 150,
      sender_number: '03211234567',
      sender_name: 'Ali',
      image_sha256:
        '9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a',
      image_bytes: 4,
      vision_status: 'done',
      vision_error: null,
      matched: true,
    });
    stubVisionFlow(
      '{"amount_rs": 150, "sender_number": "03211234567", "sender_name": "Ali", "is_payment_screenshot": true}'
    );

    await handlePaymentImageAnalysis(store, geminiConfig(), baseInput());

    expect(store.alerts).toEqual([]);
  });

  it('still analyses the image when there is no open order', async () => {
    const store = createFakeStore();
    stubVisionFlow(
      '{"amount_rs": 150, "sender_number": "03211234567", "sender_name": "Ali", "is_payment_screenshot": true}'
    );

    const proof = await handlePaymentImageAnalysis(
      store,
      geminiConfig(),
      baseInput({ openOrder: null })
    );

    expect(proof).not.toBeNull();
    expect(proof?.order_id).toBeNull();
    // Vision says payment, but with no order it is not proof of anything.
    expect(proof?.classification).toBe('unknown');
    expect(proof?.matched).toBe(false);
    expect(store.alerts).toEqual([]);
  });

  it('classifies a non-payment image as other', async () => {
    const store = createFakeStore();
    stubVisionFlow(
      '{"amount_rs": null, "sender_number": null, "sender_name": null, "is_payment_screenshot": false}'
    );

    const proof = await handlePaymentImageAnalysis(
      store,
      geminiConfig(),
      baseInput()
    );

    expect(proof?.classification).toBe('other');
    expect(proof?.matched).toBe(false);
    expect(store.alerts).toEqual([]);
  });

  it('never throws when the store fails', async () => {
    const store = createFakeStore({
      upsertProof: async () => {
        throw new Error('db down');
      },
      findProofsByImageHash: async () => {
        throw new Error('db down');
      },
    });
    stubVisionFlow(
      '{"amount_rs": 150, "sender_number": "03211234567", "sender_name": "Ali", "is_payment_screenshot": true}'
    );

    await expect(
      handlePaymentImageAnalysis(store, geminiConfig(), baseInput())
    ).resolves.toBeNull();
  });
});
