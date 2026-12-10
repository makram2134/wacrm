import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  DISPATCH_ATTEMPT_ACTION,
  DISPATCH_ATTEMPT_ENTITY_TYPE,
  findDispatchAttempt,
  markDispatchAttempt,
} from "./dispatch-marker";

const h = vi.hoisted(() => ({
  state: {
    /** Rows the audit_log insert "stored". */
    inserted: [] as Record<string, unknown>[],
    /** Error the next insert / select resolves with, if any. */
    insertError: null as { message: string } | null,
    selectError: null as { message: string } | null,
    /** Row findDispatchAttempt resolves. */
    latestAttempt: null as { created_at: string } | null,
  },
}));

function fakeDb() {
  return {
    from: (table: string) => {
      if (table !== "audit_log") throw new Error(`unexpected table: ${table}`);
      return {
        insert: (row: Record<string, unknown>) => {
          h.state.inserted.push(row);
          return {
            // markDispatchAttempt only checks `error` on the result.
            then: (
              resolve: (r: { error: { message: string } | null }) => unknown,
            ) => resolve({ error: h.state.insertError }),
          };
        },
        select: () => ({
          eq: () => ({
            eq: () => ({
              order: () => ({
                limit: () => ({
                  maybeSingle: async () => ({
                    data: h.state.latestAttempt,
                    error: h.state.selectError,
                  }),
                }),
              }),
            }),
          }),
        }),
      };
    },
  };
}

beforeEach(() => {
  h.state.inserted = [];
  h.state.insertError = null;
  h.state.selectError = null;
  h.state.latestAttempt = null;
});

describe("markDispatchAttempt", () => {
  it("writes one audit_log row with the watchdog convention", async () => {
    // The fake's insert().then is only awaited via the promise chain
    // markDispatchAttempt uses — destructure the result the same way
    // the real client does. Supabase's insert returns a thenable, so
    // awaiting it resolves { error }.
    const db = fakeDb() as never;
    await markDispatchAttempt(db, {
      accountId: "acc-1",
      conversationId: "conv-1",
      messageId: "msg-uuid-1",
      metaMessageId: "wamid.1",
    });

    expect(h.state.inserted).toHaveLength(1);
    expect(h.state.inserted[0]).toEqual({
      account_id: "acc-1",
      actor_id: null,
      action: DISPATCH_ATTEMPT_ACTION,
      entity_type: DISPATCH_ATTEMPT_ENTITY_TYPE,
      entity_id: "msg-uuid-1",
      details: {
        meta_message_id: "wamid.1",
        conversation_id: "conv-1",
      },
    });
    expect(DISPATCH_ATTEMPT_ACTION).toBe("ai_dispatch_attempt");
    expect(DISPATCH_ATTEMPT_ENTITY_TYPE).toBe("inbound_message");
  });

  it("never throws when the insert fails", async () => {
    h.state.insertError = { message: "boom" };
    const db = fakeDb() as never;
    await expect(
      markDispatchAttempt(db, {
        accountId: "acc-1",
        conversationId: "conv-1",
        messageId: "msg-uuid-1",
        metaMessageId: "wamid.1",
      }),
    ).resolves.toBeUndefined();
    // The row was still attempted.
    expect(h.state.inserted).toHaveLength(1);
  });
});

describe("findDispatchAttempt", () => {
  it("returns the latest attempt timestamp", async () => {
    h.state.latestAttempt = { created_at: "2026-12-10T04:14:01.000Z" };
    await expect(
      findDispatchAttempt(fakeDb() as never, { messageId: "msg-uuid-1" }),
    ).resolves.toEqual({ attemptedAt: "2026-12-10T04:14:01.000Z" });
  });

  it("returns null when there is no attempt", async () => {
    await expect(
      findDispatchAttempt(fakeDb() as never, { messageId: "msg-uuid-1" }),
    ).resolves.toBeNull();
  });

  it("returns null (never throws) when the lookup fails", async () => {
    h.state.selectError = { message: "boom" };
    await expect(
      findDispatchAttempt(fakeDb() as never, { messageId: "msg-uuid-1" }),
    ).resolves.toBeNull();
  });
});
