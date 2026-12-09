import { describe, it, expect, vi, beforeEach } from "vitest";

// Fake Supabase admin client: records every `messages` insert so the
// tests can assert on the persisted row without a live database.
const state = {
  messageInserts: [] as Record<string, unknown>[],
  conversationUpdates: [] as Record<string, unknown>[],
  sendMediaCalls: [] as Record<string, unknown>[],
  sendTextCalls: [] as Record<string, unknown>[],
};

vi.mock("./admin-client", () => {
  function resolve(table: string, type: string, payload: unknown) {
    if (table === "contacts" && type === "select") {
      return {
        data: { id: "contact-1", phone: "923001234567", wa_user_id: null },
        error: null,
      };
    }
    if (table === "whatsapp_config" && type === "select") {
      return {
        data: { phone_number_id: "pnid-1", access_token: "enc-token" },
        error: null,
      };
    }
    if (table === "messages" && type === "insert") {
      state.messageInserts.push(payload as Record<string, unknown>);
      return { data: null, error: null };
    }
    if (table === "conversations" && type === "update") {
      state.conversationUpdates.push(payload as Record<string, unknown>);
      return { data: null, error: null };
    }
    return { data: null, error: null };
  }

  function builder(table: string) {
    const ops = { table, type: "select", payload: undefined as unknown };
    const b: Record<string, unknown> = {
      select: () => b,
      insert: (p: unknown) => ((ops.type = "insert"), (ops.payload = p), b),
      update: (p: unknown) => ((ops.type = "update"), (ops.payload = p), b),
      eq: () => b,
      single: () => Promise.resolve(resolve(ops.table, ops.type, ops.payload)),
      maybeSingle: () =>
        Promise.resolve(resolve(ops.table, ops.type, ops.payload)),
      then: (onF: (v: unknown) => unknown, onR?: (e: unknown) => unknown) =>
        Promise.resolve(resolve(ops.table, ops.type, ops.payload)).then(
          onF,
          onR,
        ),
    };
    return b;
  }

  return {
    supabaseAdmin: () => ({
      from: (t: string) => builder(t),
    }),
  };
});

vi.mock("@/lib/whatsapp/meta-api", () => ({
  sendMediaMessage: vi.fn(async (args: Record<string, unknown>) => {
    state.sendMediaCalls.push(args);
    return { messageId: "wamid.media-1" };
  }),
  sendTextMessage: vi.fn(async (args: Record<string, unknown>) => {
    state.sendTextCalls.push(args);
    return { messageId: "wamid.text-1" };
  }),
  sendInteractiveButtons: vi.fn(async () => ({ messageId: "wamid.btn-1" })),
  sendInteractiveList: vi.fn(async () => ({ messageId: "wamid.list-1" })),
}));

vi.mock("@/lib/whatsapp/encryption", () => ({
  decrypt: () => "plain-token",
}));

vi.mock("@/lib/whatsapp/phone-utils", () => ({
  phoneVariants: (phone: string) => [phone],
  isRecipientNotAllowedError: () => false,
}));

vi.mock("@/lib/whatsapp/wa-identity", () => ({
  resolveContactSendTarget: () => ({ target: "923001234567", isPhone: true }),
}));

vi.mock("@/lib/whatsapp/conversation-scope", () => ({
  assertConversationInAccount: vi.fn(async () => {}),
}));

vi.mock("@/lib/i18n/translate", () => ({
  getT: () => (key: string) => key,
}));

import { engineSendMedia, engineSendText } from "./meta-send";

const BASE = {
  accountId: "acct-1",
  userId: "user-1",
  conversationId: "conv-1",
  contactId: "contact-1",
};

beforeEach(() => {
  state.messageInserts = [];
  state.conversationUpdates = [];
  state.sendMediaCalls = [];
  state.sendTextCalls = [];
  vi.clearAllMocks();
});

describe("engineSendMedia — media_url is persisted", () => {
  it("audio (AI voice note) persists the audio URL so the inbox can play it", async () => {
    const audioUrl =
      "https://wzxdmaknryhdcolrzert.supabase.co/storage/v1/object/public/chat-media/acct-1/1796822807115-tts-voice.ogg";

    const result = await engineSendMedia({
      ...BASE,
      kind: "audio",
      link: audioUrl,
      caption: "Aapka account number JazzCash Ali Hasnain 0305...",
    });

    expect(result).toEqual({ whatsapp_message_id: "wamid.media-1" });
    // What goes to WhatsApp is unchanged: audio, link, no caption change.
    expect(state.sendMediaCalls[0]).toMatchObject({
      kind: "audio",
      link: audioUrl,
    });
    // The persisted row carries the URL — without it the inbox renders
    // MediaUnavailable ("Audio unavailable") even though the file exists.
    expect(state.messageInserts).toHaveLength(1);
    expect(state.messageInserts[0]).toMatchObject({
      conversation_id: "conv-1",
      sender_type: "bot",
      content_type: "audio",
      content_text: "Aapka account number JazzCash Ali Hasnain 0305...",
      media_url: audioUrl,
      message_id: "wamid.media-1",
      status: "sent",
    });
  });

  it("image (proof media) persists the image URL too — same shared insert", async () => {
    const imageUrl =
      "https://wzxdmaknryhdcolrzert.supabase.co/storage/v1/object/public/chat-media/acct-1/proof.jpg";

    await engineSendMedia({
      ...BASE,
      kind: "image",
      link: imageUrl,
      caption: "Payment proof",
    });

    expect(state.messageInserts[0]).toMatchObject({
      content_type: "image",
      media_url: imageUrl,
      content_text: "Payment proof",
    });
  });

  it("document without a caption persists the URL and a null content_text", async () => {
    const docUrl =
      "https://wzxdmaknryhdcolrzert.supabase.co/storage/v1/object/public/chat-media/acct-1/file.pdf";

    await engineSendMedia({
      ...BASE,
      kind: "document",
      link: docUrl,
      filename: "file.pdf",
    });

    expect(state.messageInserts[0]).toMatchObject({
      content_type: "document",
      media_url: docUrl,
      content_text: null,
    });
  });
});

describe("engineSendText — no regression", () => {
  it("text rows stay exactly as before (no media_url key added)", async () => {
    await engineSendText({ ...BASE, text: "Hello" });

    expect(state.messageInserts).toHaveLength(1);
    expect(state.messageInserts[0]).toEqual({
      conversation_id: "conv-1",
      sender_type: "bot",
      content_type: "text",
      content_text: "Hello",
      message_id: "wamid.text-1",
      status: "sent",
      ai_generated: false,
    });
    expect("media_url" in state.messageInserts[0]).toBe(false);
  });
});
