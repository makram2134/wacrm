import { beforeEach, describe, expect, it, vi } from "vitest";

const engineSendText = vi.fn(async () => ({ whatsapp_message_id: "wamid.9" }));

vi.mock("@/lib/flows/meta-send", () => ({
  engineSendText: (...a: unknown[]) =>
    (engineSendText as unknown as (...x: unknown[]) => unknown)(...a),
}));

import {
  KEYWORD_FALLBACK_GENERIC_REPLY,
  hasAutoReplyUsageAfter,
  hasBotOrOwnerReplyAfter,
  isAiAllowedToReply,
  keywordFallbackReply,
  latestCustomerMessageId,
  sendKeywordFallbackIfNoReply,
} from "./keyword-fallback";

const h = vi.hoisted(() => ({
  state: {
    /** Per-call results for the reply-exists check (first, re-check). */
    replyCheckResults: [] as boolean[],
    /** Fallback when replyCheckResults is exhausted. */
    replyExists: false,
    /** Latest customer message id, or null when unknown. */
    latestCustomer: null as string | null,
    usageExists: false,
    /** Conversation row for the eligibility check (null = no row). */
    conversationRow: {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_autoreply_override: false,
    } as Record<string, unknown> | null,
    /** Error message for the conversation read (null = no error). */
    conversationError: null as string | null,
    /** ai_configs row for the eligibility check (null = no row). */
    configRow: { auto_reply_enabled: true, is_active: true } as Record<
      string,
      unknown
    > | null,
    /** Error message for the config read (null = no error). */
    configError: null as string | null,
    /** Whether a `Support` tag row exists. */
    supportTag: false,
    /** contact_tags count for the support check. */
    supportCount: 0,
  },
}));

function fakeDb() {
  return {
    from: (table: string) => {
      // Minimal chainable stand-in: every chain method returns the
      // builder; awaiting it (no .maybeSingle) resolves the rows for
      // the reply / usage checks; .maybeSingle answers the latest
      // customer-message lookup and the eligibility reads.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = {
        select: () => b,
        eq: () => b,
        ilike: () => b,
        in: () => b,
        gt: () => b,
        order: () => b,
        limit: () => b,
        maybeSingle: async () => {
          if (table === "messages") {
            return {
              data: h.state.latestCustomer
                ? { message_id: h.state.latestCustomer }
                : null,
              error: null,
            };
          }
          if (table === "conversations") {
            return {
              data: h.state.conversationRow,
              error: h.state.conversationError
                ? { message: h.state.conversationError }
                : null,
            };
          }
          if (table === "ai_configs") {
            return {
              data: h.state.configRow,
              error: h.state.configError
                ? { message: h.state.configError }
                : null,
            };
          }
          if (table === "tags") {
            return {
              data: h.state.supportTag ? { id: "tag-1" } : null,
              error: null,
            };
          }
          return { data: null, error: null };
        },
        then: (
          resolve: (r: {
            data: unknown[];
            count?: number;
            error: null;
          }) => unknown,
        ) => {
          let rows: unknown[] = [];
          let count: number | undefined;
          if (table === "messages") {
            const exists =
              h.state.replyCheckResults.length > 0
                ? h.state.replyCheckResults.shift()!
                : h.state.replyExists;
            rows = exists ? [{ id: "r1" }] : [];
          } else if (table === "ai_usage_log") {
            rows = h.state.usageExists ? [{ id: "u1" }] : [];
          } else if (table === "contact_tags") {
            count = h.state.supportCount;
          }
          return resolve({ data: rows, count, error: null });
        },
      };
      return b;
    },
  };
}

const BASE = {
  accountId: "acc-1",
  conversationId: "conv-1",
  contactId: "ct-1",
  userId: "u-1",
  inboundMessageId: "wamid.IN1",
  inboundText: "TikTok followers or like",
  inboundCreatedAt: "2026-12-10T04:14:01.000Z",
};

beforeEach(() => {
  h.state.replyCheckResults = [];
  h.state.replyExists = false;
  h.state.latestCustomer = "wamid.IN1";
  h.state.usageExists = false;
  h.state.conversationRow = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_autoreply_override: false,
  };
  h.state.conversationError = null;
  h.state.configRow = { auto_reply_enabled: true, is_active: true };
  h.state.configError = null;
  h.state.supportTag = false;
  h.state.supportCount = 0;
  engineSendText.mockClear();
});

describe("keywordFallbackReply — pure matcher", () => {
  it("matches the Dill Sa Dill Tak message to TikTok Followers Rs 2499", () => {
    const hit = keywordFallbackReply("TikTok followers or like");
    expect(hit?.service).toBe("TikTok Followers");
    expect(hit?.reply).toContain("Rs 2499");
    expect(hit?.reply).toContain("TikTok Followers");
  });

  it("matches every verified price (never invents one)", () => {
    const cases: Array<[string, string, string]> = [
      ["tiktok likes chahiye", "TikTok 1000 Likes", "Rs 950"],
      ["low quality tiktok likes", "TikTok Likes Low Quality", "Rs 150"],
      ["tiktok views", "TikTok Views", "Rs 60"],
      ["tiktok followers", "TikTok Followers", "Rs 2499"],
      ["tiktok comments", "TikTok Comments", "Rs 1699"],
      ["tiktok shares", "TikTok Shares", "Rs 250"],
      ["tiktok saves", "TikTok Saves", "Rs 350"],
      ["instagram followers", "Instagram Followers", "Rs 1499"],
      ["instagram likes", "Instagram Likes", "Rs 499"],
      ["instagram views", "Instagram Views", "Rs 70"],
      ["youtube subscribers", "YouTube Subscribers", "Rs 3918"],
      ["youtube likes", "YouTube Likes", "Rs 1058"],
      ["youtube 4000 watch time", "YouTube 4000 Watch Time", "Rs 15618"],
      ["facebook page followers", "Facebook Page Followers", "Rs 6518"],
      ["capcut pro pc", "CapCut PC Lifetime", "Rs 13400"],
      ["capcut", "CapCut PC Lifetime", "Rs 13400"],
      ["capcut android monthly", "CapCut Android Monthly", "Rs 3000"],
      ["capcut monthly", "CapCut Android Monthly", "Rs 3000"],
      ["capcut android yearly", "CapCut Android Yearly", "Rs 9000"],
      ["capcut yearly", "CapCut Android Yearly", "Rs 9000"],
      ["canva pro", "Canva 1 Year", "Rs 3000"],
      ["canva 1 month", "Canva 1 Month", "Rs 598"],
      ["canva monthly", "Canva 1 Month", "Rs 598"],
    ];
    for (const [text, service, price] of cases) {
      const hit = keywordFallbackReply(text);
      expect(hit?.service, text).toBe(service);
      expect(hit?.reply, text).toContain(price);
    }
  });

  it("defaults a bare metric to TikTok (the store's first service)", () => {
    expect(keywordFallbackReply("followers chahiye")?.service).toBe(
      "TikTok Followers",
    );
    expect(keywordFallbackReply("likes")?.service).toBe("TikTok 1000 Likes");
    expect(keywordFallbackReply("views")?.service).toBe("TikTok Views");
    expect(keywordFallbackReply("subscribers")?.service).toBe(
      "YouTube Subscribers",
    );
  });

  it("never quotes a price for Facebook Likes/Views or YouTube Views (no verified price)", () => {
    // These must NOT fall through to the bare-metric TikTok defaults
    // ("likes" -> Rs 950, "views" -> Rs 60): the reply carries no
    // number at all and sends the customer to website/support.
    const cases: Array<[string, string]> = [
      ["facebook likes chahiye", "Facebook Likes (no verified price)"],
      ["facebook views ki price?", "Facebook Views (no verified price)"],
      ["youtube views chahiye", "YouTube Views (no verified price)"],
    ];
    for (const [text, service] of cases) {
      const hit = keywordFallbackReply(text);
      expect(hit?.service, text).toBe(service);
      expect(hit?.reply, text).toContain("website");
      expect(hit?.reply, text).toContain("support");
      expect(hit?.reply, text).not.toContain("Rs");
      expect(hit?.reply, text).not.toMatch(/\d/);
    }
  });

  it("returns null for an unmatched message (caller sends generic)", () => {
    expect(keywordFallbackReply("salam, kya haal hai?")).toBeNull();
    expect(keywordFallbackReply("")).toBeNull();
  });

  it("matching is case-insensitive", () => {
    expect(keywordFallbackReply("TIKTOK FOLLOWERS")?.service).toBe(
      "TikTok Followers",
    );
  });
});

describe("sendKeywordFallbackIfNoReply", () => {
  it("sends the matched service reply when nobody answered", async () => {
    const result = await sendKeywordFallbackIfNoReply(fakeDb() as never, BASE);

    expect(result).toBe("sent");
    expect(engineSendText).toHaveBeenCalledTimes(1);
    expect(engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc-1",
        conversationId: "conv-1",
        contactId: "ct-1",
        text: expect.stringContaining("Rs 2499"),
      }),
    );
  });

  it("sends the generic text when no service matches — never silence", async () => {
    const result = await sendKeywordFallbackIfNoReply(fakeDb() as never, {
      ...BASE,
      inboundText: "salam, kya haal hai?",
    });

    expect(result).toBe("sent_generic");
    expect(engineSendText).toHaveBeenCalledTimes(1);
    expect(engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: KEYWORD_FALLBACK_GENERIC_REPLY }),
    );
    expect(KEYWORD_FALLBACK_GENERIC_REPLY).toBe(
      "Ji, batayein aapko exactly kya chahiye? Apni requirement tafseel se batayein.",
    );
  });

  it("skips when the AI (or anyone) already replied", async () => {
    h.state.replyExists = true;

    const result = await sendKeywordFallbackIfNoReply(fakeDb() as never, BASE);

    expect(result).toBe("skipped_has_reply");
    expect(engineSendText).not.toHaveBeenCalled();
  });

  it("skips when a newer inbound arrived — the AI handles that one", async () => {
    h.state.latestCustomer = "wamid.NEWER";

    const result = await sendKeywordFallbackIfNoReply(fakeDb() as never, BASE);

    expect(result).toBe("skipped_not_latest");
    expect(engineSendText).not.toHaveBeenCalled();
  });

  it("re-checks immediately before sending — a reply landing in between blocks the send", async () => {
    // First check: no reply. Re-check: a reply landed.
    h.state.replyCheckResults = [false, true];

    const result = await sendKeywordFallbackIfNoReply(fakeDb() as never, BASE);

    expect(result).toBe("skipped_has_reply");
    expect(engineSendText).not.toHaveBeenCalled();
  });

  it("never throws when the send fails", async () => {
    engineSendText.mockRejectedValueOnce(new Error("meta down"));

    const result = await sendKeywordFallbackIfNoReply(fakeDb() as never, BASE);

    expect(result).toBe("skipped");
  });
});

describe("eligibility — the fallback never overrides a deliberate non-reply", () => {
  const ELIG = { accountId: "acc-1", conversationId: "conv-1", contactId: "ct-1" };

  it("skips when the chat is handed off / AI turned off", async () => {
    h.state.conversationRow = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_autoreply_override: false,
    };

    const result = await sendKeywordFallbackIfNoReply(fakeDb() as never, BASE);

    expect(result).toBe("skipped_ai_off");
    expect(engineSendText).not.toHaveBeenCalled();
    await expect(isAiAllowedToReply(fakeDb() as never, ELIG)).resolves.toBe(
      false,
    );
  });

  it("skips when a human owns the thread", async () => {
    h.state.conversationRow = {
      assigned_agent_id: "agent-1",
      ai_autoreply_disabled: false,
      ai_autoreply_override: false,
    };

    const result = await sendKeywordFallbackIfNoReply(fakeDb() as never, BASE);

    expect(result).toBe("skipped_ai_off");
    expect(engineSendText).not.toHaveBeenCalled();
  });

  it("sends when the thread is assigned but pinned AI-ON (gate lifted)", async () => {
    h.state.conversationRow = {
      assigned_agent_id: "agent-1",
      ai_autoreply_disabled: false,
      ai_autoreply_override: true,
    };

    const result = await sendKeywordFallbackIfNoReply(fakeDb() as never, BASE);

    expect(result).toBe("sent");
    expect(engineSendText).toHaveBeenCalledTimes(1);
  });

  it("sends when the thread is assigned but the contact is in Support mode (gate lifted)", async () => {
    h.state.conversationRow = {
      assigned_agent_id: "agent-1",
      ai_autoreply_disabled: false,
      ai_autoreply_override: false,
    };
    h.state.supportTag = true;
    h.state.supportCount = 1;

    const result = await sendKeywordFallbackIfNoReply(fakeDb() as never, BASE);

    expect(result).toBe("sent");
    expect(engineSendText).toHaveBeenCalledTimes(1);
  });

  it("skips when the account auto-reply is off", async () => {
    h.state.configRow = { auto_reply_enabled: false, is_active: true };

    const result = await sendKeywordFallbackIfNoReply(fakeDb() as never, BASE);

    expect(result).toBe("skipped_ai_off");
    expect(engineSendText).not.toHaveBeenCalled();
  });

  it("skips when the account assistant master switch is off", async () => {
    h.state.configRow = { auto_reply_enabled: true, is_active: false };

    const result = await sendKeywordFallbackIfNoReply(fakeDb() as never, BASE);

    expect(result).toBe("skipped_ai_off");
    expect(engineSendText).not.toHaveBeenCalled();
  });

  it("fails open on a conversation read error — the dispatcher already passed these gates", async () => {
    h.state.conversationError = "db down";

    const result = await sendKeywordFallbackIfNoReply(fakeDb() as never, BASE);

    expect(result).toBe("sent");
    expect(engineSendText).toHaveBeenCalledTimes(1);
  });

  it("fails open on a config read error", async () => {
    h.state.configError = "db down";

    const result = await sendKeywordFallbackIfNoReply(fakeDb() as never, BASE);

    expect(result).toBe("sent");
    expect(engineSendText).toHaveBeenCalledTimes(1);
  });
});

describe("reply-evidence queries", () => {
  it("hasBotOrOwnerReplyAfter reads the messages table", async () => {
    h.state.replyExists = true;
    await expect(
      hasBotOrOwnerReplyAfter(fakeDb() as never, {
        conversationId: "conv-1",
        after: "2026-12-10T04:14:01.000Z",
      }),
    ).resolves.toBe(true);
    h.state.replyExists = false;
    await expect(
      hasBotOrOwnerReplyAfter(fakeDb() as never, {
        conversationId: "conv-1",
        after: "2026-12-10T04:14:01.000Z",
      }),
    ).resolves.toBe(false);
  });

  it("latestCustomerMessageId returns the newest customer wamid", async () => {
    h.state.latestCustomer = "wamid.NEWER";
    await expect(
      latestCustomerMessageId(fakeDb() as never, {
        conversationId: "conv-1",
      }),
    ).resolves.toBe("wamid.NEWER");
  });

  it("hasAutoReplyUsageAfter reads ai_usage_log", async () => {
    h.state.usageExists = true;
    await expect(
      hasAutoReplyUsageAfter(fakeDb() as never, {
        conversationId: "conv-1",
        after: "2026-12-10T04:14:01.000Z",
      }),
    ).resolves.toBe(true);
    h.state.usageExists = false;
    await expect(
      hasAutoReplyUsageAfter(fakeDb() as never, {
        conversationId: "conv-1",
        after: "2026-12-10T04:14:01.000Z",
      }),
    ).resolves.toBe(false);
  });
});
