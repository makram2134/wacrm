import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  INTERACTIVE_LIMITS,
  META_SEND_TIMEOUT_MS,
  blockUsers,
  sendInteractiveButtons,
  sendInteractiveList,
  sendTextMessage,
  unblockUsers,
} from "./meta-api";

// All assertions in this file run BEFORE the network call. We stub fetch
// to a never-resolving mock so a test that accidentally falls through to
// the request body would hang (and fail) rather than silently hit
// graph.facebook.com.
const neverFetch = () =>
  new Promise<Response>(() => {
    /* intentionally never resolves */
  });

const BASE_ARGS = {
  phoneNumberId: "test-phone",
  accessToken: "test-token",
  to: "1234567890",
  bodyText: "Body text",
} as const;

describe("sendInteractiveButtons — validation", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(neverFetch));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rejects an empty buttons array", async () => {
    await expect(
      sendInteractiveButtons({ ...BASE_ARGS, buttons: [] }),
    ).rejects.toThrow(/1-3 buttons/);
  });

  it(`rejects more than ${INTERACTIVE_LIMITS.maxButtons} buttons (Meta cap)`, async () => {
    await expect(
      sendInteractiveButtons({
        ...BASE_ARGS,
        buttons: [
          { id: "a", title: "A" },
          { id: "b", title: "B" },
          { id: "c", title: "C" },
          { id: "d", title: "D" },
        ],
      }),
    ).rejects.toThrow(/1-3 buttons/);
  });

  it("rejects a button title longer than 20 chars (Meta cap)", async () => {
    await expect(
      sendInteractiveButtons({
        ...BASE_ARGS,
        buttons: [
          { id: "a", title: "x".repeat(INTERACTIVE_LIMITS.buttonTitleMaxLength + 1) },
        ],
      }),
    ).rejects.toThrow(/exceeds 20 chars/);
  });

  it("rejects a button missing its id", async () => {
    await expect(
      sendInteractiveButtons({
        ...BASE_ARGS,
        buttons: [{ id: "", title: "Choose me" }],
      }),
    ).rejects.toThrow(/missing id/);
  });

  it("rejects an empty body text", async () => {
    await expect(
      sendInteractiveButtons({
        ...BASE_ARGS,
        bodyText: "",
        buttons: [{ id: "a", title: "A" }],
      }),
    ).rejects.toThrow(/requires bodyText/);
  });

  it("rejects a header text over the limit", async () => {
    await expect(
      sendInteractiveButtons({
        ...BASE_ARGS,
        headerText: "x".repeat(INTERACTIVE_LIMITS.headerTextMaxLength + 1),
        buttons: [{ id: "a", title: "A" }],
      }),
    ).rejects.toThrow(/headerText exceeds/);
  });

  it("sends the right payload shape when all inputs are valid", async () => {
    let captured: { url: string; body: unknown; method: string } | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        captured = {
          url,
          method: init.method ?? "GET",
          body: JSON.parse(String(init.body)),
        };
        return new Response(
          JSON.stringify({ messages: [{ id: "wamid.PASS" }] }),
          { status: 200 },
        );
      }),
    );

    const result = await sendInteractiveButtons({
      ...BASE_ARGS,
      headerText: "Hello",
      footerText: "Tap one",
      buttons: [
        { id: "yes", title: "Yes" },
        { id: "no", title: "No" },
      ],
    });

    expect(result).toEqual({ messageId: "wamid.PASS" });
    expect(captured).not.toBeNull();
    expect(captured!.method).toBe("POST");
    expect(captured!.url).toContain("test-phone/messages");
    expect(captured!.body).toMatchObject({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "1234567890",
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: "Body text" },
        header: { type: "text", text: "Hello" },
        footer: { text: "Tap one" },
        action: {
          buttons: [
            { type: "reply", reply: { id: "yes", title: "Yes" } },
            { type: "reply", reply: { id: "no", title: "No" } },
          ],
        },
      },
    });
  });
  it("sends an image header when headerImageUrl is set (replaces the text header)", async () => {
    let captured: { body: unknown } | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        captured = { body: JSON.parse(String(init.body)) };
        return new Response(
          JSON.stringify({ messages: [{ id: "wamid.PASS" }] }),
          { status: 200 },
        );
      }),
    );

    const result = await sendInteractiveButtons({
      ...BASE_ARGS,
      headerText: "AH Vision",
      headerImageUrl: "https://example.com/tiktok-poster.jpg",
      buttons: [{ id: "yes", title: "Yes" }],
    });

    expect(result).toEqual({ messageId: "wamid.PASS" });
    expect(captured).not.toBeNull();
    expect(
      (captured!.body as Record<string, unknown>).interactive,
    ).toMatchObject({
      header: {
        type: "image",
        image: { link: "https://example.com/tiktok-poster.jpg" },
      },
    });
  });
});

describe("sendInteractiveList — validation", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(neverFetch));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const ROW = { id: "r1", title: "Row 1" };

  it("rejects zero sections", async () => {
    await expect(
      sendInteractiveList({
        ...BASE_ARGS,
        buttonLabel: "Open",
        sections: [],
      }),
    ).rejects.toThrow(/1-10 sections/);
  });

  it(`rejects more than ${INTERACTIVE_LIMITS.maxListRowsTotal} rows total across sections (Meta cap)`, async () => {
    const rows = Array.from({ length: 11 }, (_, i) => ({
      id: `r${i}`,
      title: `Row ${i}`,
    }));
    await expect(
      sendInteractiveList({
        ...BASE_ARGS,
        buttonLabel: "Open",
        sections: [{ rows }],
      }),
    ).rejects.toThrow(/1-10 rows total/);
  });

  it("rejects a row title longer than 24 chars (Meta cap)", async () => {
    await expect(
      sendInteractiveList({
        ...BASE_ARGS,
        buttonLabel: "Open",
        sections: [
          {
            rows: [
              {
                id: "r1",
                title: "x".repeat(INTERACTIVE_LIMITS.listRowTitleMaxLength + 1),
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/exceeds 24 chars/);
  });

  it("rejects duplicate row ids across sections", async () => {
    await expect(
      sendInteractiveList({
        ...BASE_ARGS,
        buttonLabel: "Open",
        sections: [
          { rows: [{ id: "dupe", title: "First" }] },
          { rows: [{ id: "dupe", title: "Second" }] },
        ],
      }),
    ).rejects.toThrow(/duplicate row id/);
  });

  it("rejects an image header — Meta only allows text headers on lists", async () => {
    // Regression 2026-12-08: the Welcome Flow's list carried a header
    // image and Meta rejected every send with (#131009), so new
    // customers got only the voice note and never saw the menu.
    await expect(
      sendInteractiveList({
        ...BASE_ARGS,
        buttonLabel: "Open",
        headerImageUrl: "https://example.com/poster.jpg",
        sections: [{ rows: [ROW] }],
      }),
    ).rejects.toThrow(/do not support image headers/);
  });

  it("rejects an empty buttonLabel", async () => {
    await expect(
      sendInteractiveList({
        ...BASE_ARGS,
        buttonLabel: "",
        sections: [{ rows: [ROW] }],
      }),
    ).rejects.toThrow(/requires a buttonLabel/);
  });

  it("sends the right payload shape when valid", async () => {
    let captured: { body: unknown } | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        captured = { body: JSON.parse(String(init.body)) };
        return new Response(
          JSON.stringify({ messages: [{ id: "wamid.LIST" }] }),
          { status: 200 },
        );
      }),
    );

    const result = await sendInteractiveList({
      ...BASE_ARGS,
      buttonLabel: "Open menu",
      sections: [
        {
          title: "Orders",
          rows: [
            { id: "order_1", title: "Order #1", description: "€12" },
            { id: "order_2", title: "Order #2" },
          ],
        },
      ],
    });

    expect(result).toEqual({ messageId: "wamid.LIST" });
    expect(captured).not.toBeNull();
    expect(captured!.body).toMatchObject({
      type: "interactive",
      interactive: {
        type: "list",
        body: { text: "Body text" },
        action: {
          button: "Open menu",
          sections: [
            {
              title: "Orders",
              rows: [
                { id: "order_1", title: "Order #1", description: "€12" },
                { id: "order_2", title: "Order #2" },
              ],
            },
          ],
        },
      },
    });
  });
});

describe("blockUsers / unblockUsers — Block Users API", () => {
  const BLOCK_ARGS: { phoneNumberId: string; accessToken: string; users: string[] } = {
    phoneNumberId: "test-phone",
    accessToken: "test-token",
    users: ["+923081234567"],
  };

  function stubBlockResponse(body: unknown, status = 200) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(body), { status })),
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("blockUsers POSTs to /block_users and reports added users", async () => {
    let captured: { url: string; body: unknown } | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        captured = { url, body: JSON.parse(String(init.body)) };
        return new Response(
          JSON.stringify({
            block_users: {
              added_users: [{ input: "+923081234567", wa_id: "923081234567" }],
              failed_users: [],
            },
          }),
          { status: 200 },
        );
      }),
    );

    const result = await blockUsers({ ...BLOCK_ARGS });

    expect(captured).not.toBeNull();
    expect(captured!.url).toContain("/test-phone/block_users");
    expect(captured!.body).toMatchObject({
      messaging_product: "whatsapp",
      block_users: [{ user: "+923081234567" }],
    });
    expect(result).toEqual({ succeeded: ["+923081234567"], failed: [] });
  });

  it("blockUsers surfaces per-user failures (e.g. 24h rule) instead of a bare 200", async () => {
    stubBlockResponse({
      block_users: {
        added_users: [],
        failed_users: [
          {
            input: "+923081234567",
            errors: [
              {
                code: 131047,
                title: "Re-engagement required",
                details: "User has not messaged in the last 24 hours.",
              },
            ],
          },
        ],
      },
    });

    const result = await blockUsers({ ...BLOCK_ARGS });

    expect(result.succeeded).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].input).toBe("+923081234567");
    expect(result.failed[0].message).toContain("24 hours");
  });

  it("unblockUsers DELETEs and reports removed users", async () => {
    stubBlockResponse({
      block_users: {
        removed_users: [{ input: "+923081234567", wa_id: "923081234567" }],
        failed_users: [],
      },
    });

    const result = await unblockUsers({ ...BLOCK_ARGS });

    expect(result).toEqual({ succeeded: ["+923081234567"], failed: [] });
  });

  it("rejects an empty users list without calling Meta", async () => {
    vi.stubGlobal("fetch", vi.fn(neverFetch));
    await expect(blockUsers({ ...BLOCK_ARGS, users: [] })).rejects.toThrow(
      /No users/,
    );
  });
});

describe("Meta send timeout (metaSendFetch)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const TEXT_ARGS = {
    phoneNumberId: "test-phone",
    accessToken: "test-token",
    to: "1234567890",
    text: "Hello",
  } as const;

  it("converts a hung Meta call into a clear timeout error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      }),
    );
    await expect(sendTextMessage({ ...TEXT_ARGS })).rejects.toThrow(
      /Meta API request timed out after 30s/,
    );
  });

  it("passes an AbortSignal and still sends on a fast Meta response", async () => {
    let captured: RequestInit | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        captured = init;
        return new Response(
          JSON.stringify({ messages: [{ id: "wamid.test123" }] }),
          { status: 200 },
        );
      }),
    );
    const result = await sendTextMessage({ ...TEXT_ARGS });
    expect(result).toEqual({ messageId: "wamid.test123" });
    expect(captured!.signal).toBeInstanceOf(AbortSignal);
  });

  it("propagates a non-timeout fetch failure unchanged", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("boom");
      }),
    );
    await expect(sendTextMessage({ ...TEXT_ARGS })).rejects.toThrow("boom");
  });

  it("exposes the 30s send timeout", () => {
    expect(META_SEND_TIMEOUT_MS).toBe(30_000);
  });
});
