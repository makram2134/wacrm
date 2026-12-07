import { describe, it, expect } from "vitest";
import {
  matchesContactFilters,
  normalizeConversation,
  syncActiveConversation,
} from "./conversations";
import type { Conversation } from "@/types";

function makeConversation(
  contact: Partial<Conversation["contact"]> | null,
): Conversation {
  return {
    id: "c1",
    user_id: "u1",
    contact_id: "ct1",
    status: "open",
    unread_count: 0,
    created_at: "",
    updated_at: "",
    contact: contact
      ? {
          id: "ct1",
          user_id: "u1",
          account_id: "a1",
          phone: "123",
          created_at: "",
          updated_at: "",
          ...contact,
        }
      : undefined,
  };
}

const tag = (id: string, name = id) => ({
  id,
  user_id: "u1",
  name,
  color: "#fff",
  created_at: "",
});

describe("matchesContactFilters", () => {
  it("matches everything when no filters are set", () => {
    const conv = makeConversation({ company: "Acme", tags: [tag("t1")] });
    expect(matchesContactFilters(conv, { tagIds: [], company: null })).toBe(
      true,
    );
    expect(makeConversation(null)).toBeDefined();
    expect(
      matchesContactFilters(makeConversation(null), {
        tagIds: [],
        company: null,
      }),
    ).toBe(true);
  });

  it("uses OR logic across tags", () => {
    const conv = makeConversation({ tags: [tag("t1"), tag("t2")] });
    expect(
      matchesContactFilters(conv, { tagIds: ["t2", "t9"], company: null }),
    ).toBe(true);
    expect(
      matchesContactFilters(conv, { tagIds: ["t9"], company: null }),
    ).toBe(false);
  });

  it("excludes conversations whose contact has no tags when a tag filter is active", () => {
    const conv = makeConversation({ tags: [] });
    expect(
      matchesContactFilters(conv, { tagIds: ["t1"], company: null }),
    ).toBe(false);
    expect(
      matchesContactFilters(makeConversation(null), {
        tagIds: ["t1"],
        company: null,
      }),
    ).toBe(false);
  });

  it("matches company exactly, trimming whitespace", () => {
    const conv = makeConversation({ company: "  Acme  " });
    expect(
      matchesContactFilters(conv, { tagIds: [], company: "Acme" }),
    ).toBe(true);
    expect(
      matchesContactFilters(conv, { tagIds: [], company: "Other" }),
    ).toBe(false);
  });

  it("requires both tag and company to match when both are set (AND across facets)", () => {
    const conv = makeConversation({ company: "Acme", tags: [tag("t1")] });
    expect(
      matchesContactFilters(conv, { tagIds: ["t1"], company: "Acme" }),
    ).toBe(true);
    expect(
      matchesContactFilters(conv, { tagIds: ["t1"], company: "Other" }),
    ).toBe(false);
    expect(
      matchesContactFilters(conv, { tagIds: ["tX"], company: "Acme" }),
    ).toBe(false);
  });
});

describe("normalizeConversation", () => {
  it("flattens embedded contact_tags into contact.tags", () => {
    const raw = {
      id: "c1",
      user_id: "u1",
      contact_id: "ct1",
      status: "open" as const,
      unread_count: 0,
      created_at: "",
      updated_at: "",
      contact: {
        id: "ct1",
        user_id: "u1",
        account_id: "a1",
        phone: "123",
        created_at: "",
        updated_at: "",
        contact_tags: [{ tags: tag("t1", "VIP") }, { tags: null }],
      },
    };
    const normalized = normalizeConversation(raw);
    expect(normalized.contact?.tags).toEqual([tag("t1", "VIP")]);
    // The raw join key is dropped from the flattened contact.
    expect(
      (normalized.contact as unknown as Record<string, unknown>).contact_tags,
    ).toBeUndefined();
  });

  it("passes through a conversation with no contact", () => {
    const raw = {
      id: "c1",
      user_id: "u1",
      contact_id: "ct1",
      status: "open" as const,
      unread_count: 0,
      created_at: "",
      updated_at: "",
      contact: null,
    };
    // A contactless row passes through untouched (consumers use `?.`).
    expect(normalizeConversation(raw).contact).toBeNull();
  });
});

describe("syncActiveConversation", () => {
  function makeRow(overrides: Partial<Conversation> = {}): Conversation {
    return {
      id: "c1",
      user_id: "u1",
      contact_id: "ct1",
      status: "open",
      unread_count: 0,
      created_at: "",
      updated_at: "",
      ...overrides,
    };
  }

  it("returns null when there is no active conversation", () => {
    expect(syncActiveConversation(null, [makeRow()])).toBeNull();
  });

  it("returns the active row untouched when the fresh list has no match", () => {
    const active = makeRow({ id: "c1" });
    expect(syncActiveConversation(active, [makeRow({ id: "c2" })])).toBe(
      active,
    );
  });

  it("returns the same reference when the fresh row matches (no churn)", () => {
    const active = makeRow({
      ai_autoreply_disabled: true,
      ai_autoreply_override: false,
      assigned_agent_id: "u1",
    });
    const fresh = makeRow({
      ai_autoreply_disabled: true,
      ai_autoreply_override: false,
      assigned_agent_id: "u1",
    });
    expect(syncActiveConversation(active, [fresh])).toBe(active);
  });

  it("treats null and undefined assignment as the same (no churn)", () => {
    const active = makeRow({ assigned_agent_id: undefined });
    // The DB select returns null for an unassigned thread; the local
    // patch path stores undefined — both mean "no human owns this".
    const fresh = makeRow();
    (fresh as unknown as Record<string, unknown>).assigned_agent_id = null;
    expect(syncActiveConversation(active, [fresh])).toBe(active);
  });

  it("heals a stale-ON thread from a fresh OFF row (2026-12-07 sync discrepancy)", () => {
    // The open thread still held the pre-toggle row (AI pinned ON);
    // the fresh list read the DB after the toggle was flipped OFF.
    const staleActive = makeRow({
      ai_autoreply_disabled: false,
      ai_autoreply_override: true,
      assigned_agent_id: undefined,
      unread_count: 0,
    });
    const freshOff = makeRow({
      ai_autoreply_disabled: true,
      ai_autoreply_override: false,
      assigned_agent_id: "u1",
      unread_count: 3,
    });
    const synced = syncActiveConversation(staleActive, [freshOff]);
    expect(synced).not.toBe(staleActive);
    expect(synced?.ai_autoreply_disabled).toBe(true);
    expect(synced?.ai_autoreply_override).toBe(false);
    expect(synced?.assigned_agent_id).toBe("u1");
    // The user is reading this thread — the badge stays suppressed.
    expect(synced?.unread_count).toBe(0);
  });

  it("heals a stale-OFF thread from a fresh ON row", () => {
    const staleActive = makeRow({
      ai_autoreply_disabled: true,
      ai_autoreply_override: false,
      assigned_agent_id: "u1",
    });
    const freshOn = makeRow({
      ai_autoreply_disabled: false,
      ai_autoreply_override: true,
      assigned_agent_id: undefined,
    });
    const synced = syncActiveConversation(staleActive, [freshOn]);
    expect(synced?.ai_autoreply_disabled).toBe(false);
    expect(synced?.ai_autoreply_override).toBe(true);
    expect(synced?.assigned_agent_id).toBeUndefined();
  });

  it("syncs when only the handoff note or status changed", () => {
    const active = makeRow({
      ai_autoreply_disabled: true,
      ai_handoff_summary: null,
    });
    const fresh = makeRow({
      ai_autoreply_disabled: true,
      ai_handoff_summary: "bot handed off",
    });
    expect(syncActiveConversation(active, [fresh])).not.toBe(active);
    expect(syncActiveConversation(active, [fresh])?.ai_handoff_summary).toBe(
      "bot handed off",
    );
  });
});
