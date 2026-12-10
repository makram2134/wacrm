import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AiConfig } from './types';

// ---------------------------------------------------------------------------
// Payment-details AI catch-and-reply (PART 2) — dispatcher hook tests.
//
// Two dispatcher paths inside `dispatchInboundToAiReply`:
//   2a. Deterministic hook: the customer ASKS for payment details / an
//       account number → the locked-block / payment_settings details go
//       out with no model call at all.
//   2b. Payment-promise guard: the MODEL promised details it never
//       sent → the real details are appended in the same message, or
//       (when none are configured) the promise + pay ask are stripped
//       and the team-will-send line takes their place.
// The parser (`./payment-details-reply`), the payment-settings loader
// (`../payments/settings`) and the locked-block extractor
// (`./locked-payment-block`) all run REAL here against the mocked
// Supabase client below — only the LLM, the Meta senders and the
// context/knowledge loaders are mocked. Fake numbers ONLY, never
// real account numbers.
// ---------------------------------------------------------------------------

// The exact live model reply (2026-12-10 ~14:09 PKT, customer
// "king.s bowy") that promised payment details and sent none.
const LIVE_PROMISE_REPLY =
  'G bilkul! WhatsApp Group Seller (500+ Requests) Rs 589 mein mil jayega. ' +
  'Main payment details bhej raha hoon, payment karke screenshot bhej dein ' +
  'taake aapka kaam start karwa doon.';

// The deterministic 2a reply when payment_settings holds the fake
// numbers (JazzCash 03001234567, Easypaisa 03007654321).
const EXPECTED_PAYMENT_DETAILS_REPLY =
  'Main aapko payment details bhej rahi hoon:\n' +
  'JazzCash: 03001234567\n' +
  'Easypaisa: 03007654321\n' +
  'Payment ke baad screenshot bhej dein.';

// The live promise reply with the real details appended by the 2b
// guard — same message, promise made true.
const EXPECTED_GUARDED_REPLY =
  LIVE_PROMISE_REPLY + '\nJazzCash: 03001234567\nEasypaisa: 03007654321';

// The live promise reply with NO details configured: promise + pay
// ask stripped, team-will-send line in their place.
const EXPECTED_STRIPPED_REPLY =
  'G bilkul! WhatsApp Group Seller (500+ Requests) Rs 589 mein mil jayega. ' +
  'Payment details hamari team aapko jald bhej degi.';

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  engineSendMedia: vi.fn(),
  engineSendInteractiveButtons: vi.fn(),
  engineSendInteractiveList: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  isSupportConversation: vi.fn(),
  latestInboundMessage: vi.fn(),
  transcribeVoiceNote: vi.fn(),
  getStorePrices: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    claim: true as boolean,
    rpcError: null as { message: string } | null,
    updatePayload: null as Record<string, unknown> | null,
    updates: [] as { payload: Record<string, unknown>; isNull: string[] }[],
    rpcCalls: [] as { name: string; args: unknown }[],
    latestInbound: [] as { message_id: string }[],
    memory: null as Record<string, unknown> | null,
    savedMemory: null as Record<string, unknown> | null,
    /** payment_settings row for the account (null = not configured). */
    paymentSettings: null as Record<string, unknown> | null,
    /** orders rows inserted by recordWebsiteOrder, in order. */
    orders: [] as Record<string, unknown>[],
    /** audit_log website_order_recorded markers, keyed by wamid. */
    orderMarkers: [] as { meta_message_id: string; order_id: string }[],
    /** When set, the marker lookup returns this error (record failure). */
    markerError: null as { message: string } | null,
  },
}));

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }));
vi.mock('./query', () => ({
  latestInboundMessage: h.latestInboundMessage,
  latestUserMessage: (messages: { role: string; content: string }[]) => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return messages[i].content;
    }
    return messages.length > 0 ? messages[messages.length - 1].content : '';
  },
}));
vi.mock('@/lib/store-prices', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-prices')>();
  return { ...actual, getStorePrices: h.getStorePrices };
});
vi.mock('./transcribe', () => ({ transcribeVoiceNote: h.transcribeVoiceNote }));
vi.mock('./support', () => ({
  isSupportConversation: h.isSupportConversation,
}));
vi.mock('./context', () => ({
  buildConversationContext: h.buildConversationContext,
}));
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }));
vi.mock('./generate', () => ({ generateReply: h.generateReply }));
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  engineSendMedia: h.engineSendMedia,
  engineSendInteractiveButtons: h.engineSendInteractiveButtons,
  engineSendInteractiveList: h.engineSendInteractiveList,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}));
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTypingIndicator: h.sendTypingIndicator,
}));
// The dispatcher throttles on the real in-memory limiter (30/min per
// account); the limiter itself is covered by its own tests — here it
// always allows, so every dispatch reaches the hook.
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true, remaining: 29, reset: 0, limit: 30 }),
  RATE_LIMITS: { aiAutoReplyAccount: { limit: 30, windowMs: 60_000 } },
}));
// Only the voice synthesis is stubbed: everything else in the TTS
// module (voice resolution, constants) stays real.
vi.mock('@/lib/experience/tts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/experience/tts')>();
  return { ...actual, synthesizeVoiceWithFallback: vi.fn() };
});
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.autoResponders, error: null }),
        };
        return chain;
      }
      if (table === 'messages') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.latestInbound, error: null }),
        };
        return chain;
      }
      if (table === 'conversation_memories') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: () =>
            Promise.resolve({ data: h.state.memory, error: null }),
          upsert: (row: Record<string, unknown>) => {
            h.state.savedMemory = row;
            return Promise.resolve({ error: null });
          },
        };
        return chain;
      }
      if (table === 'voice_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () => Promise.resolve({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === 'conversation_voice_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () => Promise.resolve({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === 'payment_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({
                  data: h.state.paymentSettings,
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'audit_log') {
        const eqArgs: Record<string, unknown> = {};
        const chain = {
          select: () => chain,
          eq: (col: string, val: unknown) => {
            eqArgs[col] = val;
            return chain;
          },
          order: () => chain,
          limit: () => chain,
          maybeSingle: () => {
            if (h.state.markerError) {
              return Promise.resolve({
                data: null,
                error: h.state.markerError,
              });
            }
            const marker = h.state.orderMarkers.find(
              (m) =>
                m.meta_message_id ===
                (eqArgs['details->>meta_message_id'] as string)
            );
            return Promise.resolve({
              data: marker ? { details: { order_id: marker.order_id } } : null,
              error: null,
            });
          },
          insert: (row: Record<string, unknown>) => {
            const details = row.details as {
              meta_message_id: string;
              order_id: string;
            };
            h.state.orderMarkers.push({
              meta_message_id: details.meta_message_id,
              order_id: details.order_id,
            });
            return Promise.resolve({ error: null });
          },
        };
        return chain;
      }
      if (table === 'orders') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          limit: () => Promise.resolve({ data: [], error: null }),
          insert: (payload: Record<string, unknown>) => {
            const orderId = `order-${h.state.orders.length + 1}`;
            h.state.orders.push({ id: orderId, ...payload });
            return {
              select: () => ({
                single: () =>
                  Promise.resolve({ data: { id: orderId }, error: null }),
              }),
            };
          },
        };
        return chain;
      }
      if (table === 'conversations') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({ data: h.state.conv, error: null }),
            }),
          }),
          update: (payload: Record<string, unknown>) => {
            h.state.updatePayload = { ...h.state.updatePayload, ...payload };
            const record = { payload, isNull: [] as string[] };
            h.state.updates.push(record);
            const result = Promise.resolve({ error: null });
            const filter = Object.assign(result, {
              is: (column: string) => {
                record.isNull.push(column);
                return result;
              },
            });
            return { eq: () => filter };
          },
        };
      }
      // Permissive default for every other table the real loaders
      // touch (key pool, sales knowledge, …): an empty result, so
      // those legs fail open exactly as they do in production.
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        in: () => chain,
        order: () => chain,
        limit: () => chain,
        maybeSingle: () => Promise.resolve({ data: null, error: null }),
        single: () => Promise.resolve({ data: null, error: null }),
        insert: () => Promise.resolve({ error: null }),
        upsert: () => Promise.resolve({ error: null }),
        update: () => ({ eq: () => Promise.resolve({ error: null }) }),
        then: (resolve: (v: { data: unknown[]; error: null }) => void) =>
          resolve({ data: [], error: null }),
      };
      return chain;
    },
    rpc: (name: string, args: unknown) => {
      h.state.rpcCalls.push({ name, args });
      return Promise.resolve({ data: h.state.claim, error: h.state.rpcError });
    },
  }),
}));

import {
  dispatchInboundToAiReply,
  PINNED_ON_HANDOFF_FALLBACK,
} from './auto-reply';

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  inboundMessageId: 'wamid.inbound-1',
};

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    baseUrl: null,
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  };
}

beforeEach(() => {
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  };
  h.state.autoResponders = [];
  h.state.claim = true;
  h.state.rpcError = null;
  h.state.updatePayload = null;
  h.state.updates = [];
  h.state.rpcCalls = [];
  h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }];
  h.state.memory = null;
  h.state.savedMemory = null;
  h.state.paymentSettings = {
    account_id: 'acct-1',
    jazzcash_number: '03001234567',
    easypaisa_number: '03007654321',
    jazzcash_link: null,
    easypaisa_link: null,
  };
  h.state.orders = [];
  h.state.orderMarkers = [];
  h.state.markerError = null;
  h.loadAiConfig.mockResolvedValue(aiConfig());
  h.buildConversationContext.mockResolvedValue([
    { role: 'user', content: 'TikTok followers chahiye' },
  ]);
  h.retrieveKnowledge.mockResolvedValue([]);
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false });
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' });
  h.engineSendMedia.mockResolvedValue({ whatsapp_message_id: 'm-media' });
  h.engineSendInteractiveButtons.mockResolvedValue({
    whatsapp_message_id: 'm-btn',
  });
  h.engineSendInteractiveList.mockResolvedValue({
    whatsapp_message_id: 'm-list',
  });
  h.loadAccountMetaCredentials.mockResolvedValue({
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
  });
  h.sendTypingIndicator.mockResolvedValue(undefined);
  h.isSupportConversation.mockResolvedValue(false);
  h.latestInboundMessage.mockResolvedValue(null);
  h.transcribeVoiceNote.mockResolvedValue('transcribed voice text');
  h.getStorePrices.mockResolvedValue([
    { category: 'TikTok', name: 'TikTok USA Real 1k Likes', prices: [950] },
    { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [150] },
  ]);
});


describe('payment details — 2a deterministic hook', () => {
  it('explicit request ("account number bhej dein") → deterministic reply with the fake numbers, model never called', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'account number bhej dein' },
    ]);

    await dispatchInboundToAiReply(ARGS);

    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: EXPECTED_PAYMENT_DETAILS_REPLY,
      })
    );
    // TEXT ONLY: no voice note, no media, no interactive send.
    expect(h.engineSendMedia).not.toHaveBeenCalled();
    expect(h.engineSendInteractiveButtons).not.toHaveBeenCalled();
    expect(h.engineSendInteractiveList).not.toHaveBeenCalled();
    // No website order was placed — this is a details ask, not an order.
    expect(h.state.orders).toHaveLength(0);
  });

  it('method-number ask ("JazzCash number kya hai") → same deterministic reply, model never called', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'JazzCash number kya hai' },
    ]);

    await dispatchInboundToAiReply(ARGS);

    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: EXPECTED_PAYMENT_DETAILS_REPLY })
    );
  });

  it('locked block in config.systemPrompt supplies the details (payment_settings empty)', async () => {
    // Fake-fixture numbers only — same shape as the locked-block
    // fixture in auto-reply-website-order.test.ts.
    const LOCKED_SYSTEM_PROMPT = JSON.stringify({
      official_payment_block: {
        locked_message: [
          'OFFICIAL PAYMENT DETAILS',
          '',
          '1. JazzCash',
          'Account Number: 03001234567',
          '',
          '2. EasyPaisa',
          'Account Number: 03007654321',
        ].join('\n'),
      },
    });
    h.state.paymentSettings = null;
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ systemPrompt: LOCKED_SYSTEM_PROMPT })
    );
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'payment details bhej dein' },
    ]);

    await dispatchInboundToAiReply(ARGS);

    expect(h.generateReply).not.toHaveBeenCalled();
    const sent = h.engineSendText.mock.calls[0][0].text as string;
    expect(sent).toContain('Main aapko payment details bhej rahi hoon:');
    expect(sent).toContain('JazzCash: 03001234567');
    expect(sent).toContain('EasyPaisa: 03007654321');
    expect(sent).toContain('Payment ke baad screenshot bhej dein.');
  });

  it('no details configured → team-will-send line, never an invented number', async () => {
    h.state.paymentSettings = null;
    h.loadAiConfig.mockResolvedValue(aiConfig({ systemPrompt: null }));
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'account number bhej dein' },
    ]);

    await dispatchInboundToAiReply(ARGS);

    expect(h.generateReply).not.toHaveBeenCalled();
    const sent = h.engineSendText.mock.calls[0][0].text as string;
    expect(sent).toBe(
      'Payment details hamari team aapko jald bhej degi. Shukriya!'
    );
    expect(sent).not.toContain('JazzCash:');
    expect(sent).not.toContain('Easypaisa:');
    expect(sent).not.toContain('0300');
  });

  it('payment confirmation ("payment kar di, screenshot bhej di") → NO deterministic reply, model path runs', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'payment kar di, screenshot bhej di' },
    ]);

    await dispatchInboundToAiReply(ARGS);

    // The confirmation belongs to the payment flow, never to this
    // reply — the model is consulted and its reply goes out.
    expect(h.generateReply).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello!' })
    );
  });

  it('ordinary question ("TikTok followers chahiye") → unchanged, model path runs', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'TikTok followers chahiye' },
    ]);

    await dispatchInboundToAiReply(ARGS);

    expect(h.generateReply).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello!' })
    );
  });
});

describe('payment details — 2b payment-promise guard (model path)', () => {
  it('model promises details without numbers → fake numbers appended in the same message', async () => {
    h.generateReply.mockResolvedValue({
      text: LIVE_PROMISE_REPLY,
      handoff: false,
    });

    await dispatchInboundToAiReply(ARGS);

    expect(h.generateReply).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: EXPECTED_GUARDED_REPLY,
      })
    );
  });

  it('same promise with NO details configured → promise + pay ask stripped, team line present', async () => {
    h.state.paymentSettings = null;
    h.loadAiConfig.mockResolvedValue(aiConfig({ systemPrompt: null }));
    h.generateReply.mockResolvedValue({
      text: LIVE_PROMISE_REPLY,
      handoff: false,
    });

    await dispatchInboundToAiReply(ARGS);

    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: EXPECTED_STRIPPED_REPLY })
    );
    const sent = h.engineSendText.mock.calls[0][0].text as string;
    expect(sent).not.toContain('payment details bhej raha hoon');
    expect(sent).not.toContain('payment karke screenshot');
    expect(sent).not.toContain('0300');
  });

  it('model reply already containing a number → unchanged', async () => {
    const WITH_NUMBER =
      'Main payment details bhej raha hoon — JazzCash: 03001234567, ' +
      'payment karke screenshot bhej dein.';
    h.generateReply.mockResolvedValue({ text: WITH_NUMBER, handoff: false });

    await dispatchInboundToAiReply(ARGS);

    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: WITH_NUMBER })
    );
  });

  it('ordinary model reply with no promise → unchanged', async () => {
    const ORDINARY =
      'TikTok 1000 Likes Rs 950 mein mil jayega, apni link bhej dein.';
    h.generateReply.mockResolvedValue({ text: ORDINARY, handoff: false });

    await dispatchInboundToAiReply(ARGS);

    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: ORDINARY })
    );
  });

  it('pinned-on handoff fallback passes through the guard untouched', async () => {
    // Pinned-on chat + a model that returns only [[HANDOFF]]: the
    // guard lives AFTER handoff handling, and the fallback carries
    // no payment promise, so it must go out byte-identical.
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 1,
      ai_autoreply_override: true,
    };
    h.generateReply.mockResolvedValue({ text: '', handoff: true });

    await dispatchInboundToAiReply(ARGS);

    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: PINNED_ON_HANDOFF_FALLBACK })
    );
  });
});
