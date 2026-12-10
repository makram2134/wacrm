import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AiConfig } from './types';

// ---------------------------------------------------------------------------
// Website order AI catch-and-reply — dispatcher hook tests.
//
// The hook lives inside `dispatchInboundToAiReply` (after the
// eligibility gates, before the model call): a parsed website order
// gets the deterministic confirmation + a recorded order instead of
// the generic model reply / pinned-on handoff fallback. The parser
// (`./website-order`), the recorder (`../orders/website-order`) and
// the payment-settings loader (`../payments/settings`) all run REAL
// here against the mocked Supabase client below, so the dedupe
// marker and the payment-details fallback are exercised for real —
// only the LLM, the Meta senders and the context/knowledge loaders
// are mocked.
// ---------------------------------------------------------------------------

// The store's exact prefilled text (same fixture as website-order.test.ts).
const PER_1K_ORDER_TEXT = [
  'NEW ORDER – AH VISION',
  '----------------------',
  'Service: TikTok USA Real 1k Likes',
  'Guarantee: Lifetime Guaranteed',
  'Quantity: 1k (1 x 1k)',
  'Rate: PKR 950 / 1k',
  'Total: PKR 950',
  '----------------------',
  'Please confirm my order. Thank you!',
].join('\n');

const FLAT_ORDER_TEXT = [
  'NEW ORDER – AH VISION',
  '----------------------',
  'Service: Canva Pro (1 Month)',
  'Guarantee: No Guarantee',
  'Quantity: 2',
  'Price: PKR 499 each',
  'Total: PKR 998',
  '----------------------',
  'Please confirm my order. Thank you!',
].join('\n');

// Malformed: the Total line is missing, so the 9-line shape breaks.
const MALFORMED_ORDER_TEXT = [
  'NEW ORDER – AH VISION',
  '----------------------',
  'Service: TikTok USA Real 1k Likes',
  'Guarantee: Lifetime Guaranteed',
  'Quantity: 1k (1 x 1k)',
  'Rate: PKR 950 / 1k',
  '----------------------',
  'Please confirm my order. Thank you!',
].join('\n');

const EXPECTED_ORDER_REPLY =
  'Assalam-o-Alaikum! Aapka order confirm hai — TikTok USA Real 1k Likes, Quantity: 1k (1 x 1k), Total: PKR 950. ' +
  'Main aapko payment details bhej rahi hoon:\n' +
  'JazzCash: 03001234567\n' +
  'Easypaisa: 03007654321\n' +
  'Payment kar dein aur payment ka screenshot bhej dein, aur apni link bhi de dein taake aapka order start kar dein. Shukriya!';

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
    { role: 'user', content: PER_1K_ORDER_TEXT },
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

describe('website order — hook beats the generic reply', () => {
  it('sends the deterministic order confirmation and never calls the model', async () => {
    await dispatchInboundToAiReply(ARGS);

    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: EXPECTED_ORDER_REPLY,
      })
    );
    // TEXT ONLY: no voice note, no media, no interactive send.
    expect(h.engineSendMedia).not.toHaveBeenCalled();
    expect(h.engineSendInteractiveButtons).not.toHaveBeenCalled();
    expect(h.engineSendInteractiveList).not.toHaveBeenCalled();
  });

  it('records exactly one order_placed order (no payment, no proof) before the reply', async () => {
    await dispatchInboundToAiReply(ARGS);

    expect(h.state.orders).toHaveLength(1);
    expect(h.state.orders[0]).toMatchObject({
      service_name: 'TikTok USA Real 1k Likes',
      quantity: 1,
      unit_price_rs: 950,
      total_rs: 950,
      status: 'order_placed',
    });
    expect(h.state.orders[0]).not.toHaveProperty('payment_proof_message_id');
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
  });

  it('beats the pinned-on handoff fallback — no "exactly kya chahiye?" even when the model would hand off', async () => {
    // Pinned-on chat + a model that returns only [[HANDOFF]]: the
    // old path would send PINNED_ON_HANDOFF_FALLBACK. The order
    // hook runs before the model call, so the model is never even
    // consulted and the fallback can never fire.
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 1,
      ai_autoreply_override: true,
    };
    h.generateReply.mockResolvedValue({ text: '', handoff: true });

    await dispatchInboundToAiReply(ARGS);

    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: EXPECTED_ORDER_REPLY })
    );
    expect(h.engineSendText).not.toHaveBeenCalledWith(
      expect.objectContaining({ text: PINNED_ON_HANDOFF_FALLBACK })
    );
    const sent = h.engineSendText.mock.calls[0][0].text as string;
    expect(sent).not.toMatch(/kya chahiye/i);
    expect(sent).not.toContain('kya madad kar sakta hoon');
    expect(sent).not.toContain('ah-vision-store.vercel.app');
  });

  it('first message: the order reply still goes out with no prior context and no memory', async () => {
    // The customer's FIRST message is the order itself — the
    // context holds only that one turn and there is no 24h memory.
    // The hook parses the latest user turn, not the history, so the
    // reply does not depend on prior turns. (At the route level the
    // Welcome Flow's sends run before this dispatcher and the
    // auto-pin lets the dispatcher run at all on a flow-consumed
    // first message — see route.test.ts, "auto-ON chatbot for new
    // contacts" + the website-order first-message test there.)
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: PER_1K_ORDER_TEXT },
    ]);
    h.state.memory = null;

    await dispatchInboundToAiReply(ARGS);

    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: EXPECTED_ORDER_REPLY })
    );
    expect(h.state.orders).toHaveLength(1);
  });

  it('a flat (Price each) order is confirmed with its own quantity and total', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: FLAT_ORDER_TEXT },
    ]);

    await dispatchInboundToAiReply(ARGS);

    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining(
          'Aapka order confirm hai — Canva Pro (1 Month), Quantity: 2, Total: PKR 998.'
        ),
      })
    );
    expect(h.state.orders).toHaveLength(1);
    expect(h.state.orders[0]).toMatchObject({
      service_name: 'Canva Pro (1 Month)',
      quantity: 2,
      total_rs: 998,
      status: 'order_placed',
    });
  });

  it('with no payment details configured, says the team will send them — never an invented number', async () => {
    h.state.paymentSettings = null;

    await dispatchInboundToAiReply(ARGS);

    const sent = h.engineSendText.mock.calls[0][0].text as string;
    expect(sent).toContain('Payment details hamari team aapko jald bhej degi.');
    expect(sent).not.toContain('JazzCash:');
    expect(sent).not.toContain('Easypaisa:');
    expect(sent).toContain('Aapka order confirm hai');
    expect(h.state.orders).toHaveLength(1);
  });
});

describe('website order — eligibility gates still apply', () => {
  it('AI OFF sends nothing and records nothing', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }));

    await dispatchInboundToAiReply(ARGS);

    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.state.orders).toHaveLength(0);
  });

  it('a human-assigned thread (Take over) sends nothing and records nothing', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    };

    await dispatchInboundToAiReply(ARGS);

    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.state.orders).toHaveLength(0);
  });

  it('a paused conversation (auto-reply disabled) sends nothing and records nothing', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    };

    await dispatchInboundToAiReply(ARGS);

    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.state.orders).toHaveLength(0);
  });
});

describe('website order — duplicate delivery and malformed text', () => {
  it('a duplicate dispatch of the same wamid creates NO second order', async () => {
    await dispatchInboundToAiReply(ARGS);
    expect(h.state.orders).toHaveLength(1);

    // Meta redelivery of the same message (same wamid): the
    // recordWebsiteOrder audit_log marker answers created:false, so
    // no second order row is inserted. (The single-reply half lives
    // at the route: its duplicate-retry gate does not re-invoke the
    // dispatcher once a bot reply exists — see route.test.ts.)
    await dispatchInboundToAiReply(ARGS);

    expect(h.state.orders).toHaveLength(1);
    expect(h.state.orderMarkers).toHaveLength(1);
    expect(h.state.orderMarkers[0].meta_message_id).toBe('wamid.inbound-1');
  });

  it('a second, different message for the same service DOES create a second order', async () => {
    await dispatchInboundToAiReply(ARGS);
    expect(h.state.orders).toHaveLength(1);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);

    // A genuinely new message: it is now the latest inbound, so the
    // hasNewerInbound guard does not suppress its reply either.
    h.state.latestInbound = [{ message_id: 'wamid.inbound-2' }];
    await dispatchInboundToAiReply({
      ...ARGS,
      inboundMessageId: 'wamid.inbound-2',
    });

    expect(h.state.orders).toHaveLength(2);
    expect(h.engineSendText).toHaveBeenCalledTimes(2);
  });

  it('malformed order text falls back to the normal AI reply — never silence, never raw JSON', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: MALFORMED_ORDER_TEXT },
    ]);

    await dispatchInboundToAiReply(ARGS);

    expect(h.generateReply).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello!' })
    );
    expect(h.state.orders).toHaveLength(0);
  });

  it('ordinary chat never triggers the order path', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'TikTok likes ki price kya hai?' },
    ]);

    await dispatchInboundToAiReply(ARGS);

    expect(h.generateReply).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello!' })
    );
    expect(h.state.orders).toHaveLength(0);
  });

  it('a record failure still sends the reply — it never silences the customer', async () => {
    // The marker lookup fails, so recordWebsiteOrder throws: the
    // hook logs and continues to the deterministic reply.
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.state.markerError = { message: 'db down' };

    await dispatchInboundToAiReply(ARGS);

    expect(err).toHaveBeenCalledWith(
      expect.stringContaining('website order record failed'),
      expect.anything()
    );
    err.mockRestore();
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: EXPECTED_ORDER_REPLY })
    );
    expect(h.state.orders).toHaveLength(0);
  });

  it('without an inbound wamid the reply still goes out (unrecorded, never a crash)', async () => {
    // No wamid to dedupe on — the hook skips recording rather than
    // inventing an id, and the customer still gets the confirmation.
    await dispatchInboundToAiReply({ ...ARGS, inboundMessageId: '' });

    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: EXPECTED_ORDER_REPLY })
    );
    expect(h.state.orders).toHaveLength(0);
  });
});

describe('website order — locked payment block wiring', () => {
  // Fake-fixture numbers only — never real account numbers. Same
  // shape as the parser fixture in locked-payment-block.test.ts:
  // a JSON system prompt whose official_payment_block holds the
  // verbatim locked message.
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

  it('locked block in config.systemPrompt supplies the payment details (payment_settings empty)', async () => {
    // payment_settings is empty for this account, so the reply can
    // only come from the locked block — this proves the hook passes
    // it through as buildWebsiteOrderReply's 3rd argument.
    h.state.paymentSettings = null;
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ systemPrompt: LOCKED_SYSTEM_PROMPT })
    );

    await dispatchInboundToAiReply(ARGS);

    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    // Same order, same numbers — but the locked block's own labels:
    // the parser emits "EasyPaisa" (capital P), where the
    // payment_settings path emits "Easypaisa", so the reply is not
    // byte-identical to EXPECTED_ORDER_REPLY. Assert the content.
    const sent = h.engineSendText.mock.calls[0][0].text as string;
    expect(sent).toContain(
      'Assalam-o-Alaikum! Aapka order confirm hai — TikTok USA Real 1k Likes, Quantity: 1k (1 x 1k), Total: PKR 950.'
    );
    expect(sent).toContain('JazzCash: 03001234567');
    expect(sent).toContain('EasyPaisa: 03007654321');
    expect(sent).toContain('Payment kar dein');
    expect(h.state.orders).toHaveLength(1);
  });

  it('both sources empty (no locked block + no payment_settings) → no payment ask, team-will-send line', async () => {
    // systemPrompt is null (no block) AND payment_settings is
    // empty: the reply must never ask the customer to pay with no
    // details to pay to.
    h.state.paymentSettings = null;
    h.loadAiConfig.mockResolvedValue(aiConfig({ systemPrompt: null }));

    await dispatchInboundToAiReply(ARGS);

    const sent = h.engineSendText.mock.calls[0][0].text as string;
    expect(sent).toContain(
      'Payment details hamari team aapko jald bhej degi.'
    );
    expect(sent).not.toContain('Payment kar dein');
    expect(sent).not.toContain('JazzCash:');
    expect(sent).not.toContain('Easypaisa:');
    expect(sent).toContain('Apni link bhi de dein');
    expect(sent).toContain('Aapka order confirm hai');
    expect(h.state.orders).toHaveLength(1);
  });
});
