import { describe, it, expect } from "vitest";
import { isAiToggleOn } from "./toggle";
import { resolveAiListStatus } from "./ai-list-status";

/**
 * Cross-surface agreement for the per-chat AI state — the regression
 * test for the 2026-12-07 sync discrepancy, where the Ali conversation
 * showed the header switch ON + the list "AI" pill while /ai-chats
 * showed "AI is ON in 0 chats".
 *
 * All three surfaces derive from the SAME conversation row plus the
 * SAME account status, so they agree whenever they see the same row:
 *   - header switch: `isAiToggleOn` (the *effective* state — will
 *     the bot answer the next inbound here?)
 *   - list pill: `resolveAiListStatus` (same effective state)
 *   - /ai-chats: lists exactly the pinned-on rows
 *     (`ai_autoreply_override = true`, see `listPinnedAiChats`)
 *
 * The 23:04 disagreement was therefore never three surfaces
 * disagreeing about one row — it was the inbox holding a STALE row
 * (the pre-toggle ON row) while /ai-chats read the fresh DB row
 * (OFF). The test below pins the exact stale-row shape: with it, the
 * two inbox surfaces agree with each other and disagree with
 * /ai-chats, reproducing the observation. Healing the row (see
 * `syncActiveConversation`) heals all three surfaces at once.
 *
 * One by-design exception is pinned here so nobody "fixes" it by
 * accident: /ai-chats lists PINS, not effective-ON. A Support-mode
 * chat (or an unpinned, unassigned chat with no active message
 * automations) is effectively ON — header + pill say AI — without
 * being pinned, so it correctly does not appear in /ai-chats.
 */

interface Row {
  disabled: boolean;
  override: boolean;
  assignedAgentId: string | null;
  supportMode: boolean;
}

interface AccountStatus {
  autoReplyOn: boolean;
  hasActiveMessageAutomations: boolean;
}

const ACCOUNT_ON: AccountStatus = {
  autoReplyOn: true,
  hasActiveMessageAutomations: false,
};

/** Inbox thread-header switch (effective ON/OFF). */
function headerSwitch(row: Row, accountStatus: AccountStatus): boolean {
  return isAiToggleOn({
    accountAutoReplyOn: accountStatus.autoReplyOn,
    hasActiveMessageAutomations: accountStatus.hasActiveMessageAutomations,
    disabled: row.disabled,
    assignedAgentId: row.assignedAgentId,
    override: row.override,
    supportMode: row.supportMode,
  });
}

/** Conversation-list indicator. */
function listPill(row: Row, accountStatus: AccountStatus) {
  return resolveAiListStatus(accountStatus, {
    disabled: row.disabled,
    assignedAgentId: row.assignedAgentId,
    override: row.override,
    supportMode: row.supportMode,
  });
}

/** /ai-chats membership: the manager lists exactly the pinned rows. */
function isPinned(row: Row): boolean {
  return row.override === true;
}

/** All three surfaces read from one row — assert they agree on it. */
function surfacesAgree(
  row: Row,
  accountStatus: AccountStatus,
  expectedOn: boolean,
) {
  expect(headerSwitch(row, accountStatus)).toBe(expectedOn);
  expect(listPill(row, accountStatus)).toBe(
    expectedOn ? "ai" : "handover",
  );
  expect(isPinned(row)).toBe(expectedOn);
}

describe("AI surfaces agree on the same row", () => {
  it("DB OFF row (23:04 truth: paused, pin cleared, assigned): all OFF", () => {
    const dbRow: Row = {
      disabled: true,
      override: false,
      assignedAgentId: "user-1",
      supportMode: false,
    };
    surfacesAgree(dbRow, ACCOUNT_ON, false);
  });

  it("pinned-ON row: all ON", () => {
    const dbRow: Row = {
      disabled: false,
      override: true,
      assignedAgentId: null,
      supportMode: false,
    };
    surfacesAgree(dbRow, ACCOUNT_ON, true);
  });

  it("unpinned, unassigned, no automations: effectively ON but not pinned (by design)", () => {
    const row: Row = {
      disabled: false,
      override: false,
      assignedAgentId: null,
      supportMode: false,
    };
    expect(headerSwitch(row, ACCOUNT_ON)).toBe(true);
    expect(listPill(row, ACCOUNT_ON)).toBe("ai");
    // /ai-chats lists pins, not effective-ON — this row is correctly
    // absent there. Not a sync bug; the pin is what the manager tracks.
    expect(isPinned(row)).toBe(false);
  });

  it("same row with active message automations: all OFF", () => {
    const row: Row = {
      disabled: false,
      override: false,
      assignedAgentId: null,
      supportMode: false,
    };
    const withAutomations: AccountStatus = {
      autoReplyOn: true,
      hasActiveMessageAutomations: true,
    };
    surfacesAgree(row, withAutomations, false);
  });

  it("Support-mode chat: effectively ON but not pinned (by design)", () => {
    const row: Row = {
      disabled: false,
      override: false,
      assignedAgentId: "user-1",
      supportMode: true,
    };
    expect(headerSwitch(row, ACCOUNT_ON)).toBe(true);
    expect(listPill(row, ACCOUNT_ON)).toBe("ai");
    expect(isPinned(row)).toBe(false);
  });
});

describe("23:04 sync discrepancy, reproduced from the stale row", () => {
  it("stale pre-toggle row shows header ON + pill AI while /ai-chats shows 0", () => {
    // The inbox still held the row from the 22:24 ON test; the DB
    // (and /ai-chats, which reads it fresh) had the 22:28 OFF flip.
    const staleInboxRow: Row = {
      disabled: false,
      override: true,
      assignedAgentId: null,
      supportMode: false,
    };
    const freshDbRow: Row = {
      disabled: true,
      override: false,
      assignedAgentId: "user-1",
      supportMode: false,
    };

    // What the user saw at 23:04: inbox ON, /ai-chats 0.
    expect(headerSwitch(staleInboxRow, ACCOUNT_ON)).toBe(true);
    expect(listPill(staleInboxRow, ACCOUNT_ON)).toBe("ai");
    expect(isPinned(freshDbRow)).toBe(false);

    // Healing the inbox row to the fresh DB row heals every surface:
    // the header, the pill and the manager then all read OFF.
    surfacesAgree(freshDbRow, ACCOUNT_ON, false);
  });
});
