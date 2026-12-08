// ============================================================
// Conversation assignment — Team inbox (feature 13).
//
// `assigned_agent_id` is the single "who owns this chat" column on
// conversations. Assigning is what makes the AI stand down for a
// thread (see `src/lib/ai/toggle.ts`: a human owner means the bot
// stops answering unless the chat is pinned on or Support-mode), and
// it is what the `assign_conversation` automation step writes too —
// so this module only ever touches that one column, and never the
// AI flags themselves. The toggle / auto-reply / automation paths
// keep working exactly as before; assignment just selects the
// human they defer to.
// ============================================================

import { canManageMembers, type AccountRole } from "@/lib/auth/roles";

export interface AssignmentResult {
  assignedAgentId: string | null;
  rejected: boolean;
}

export function resolveAssignmentResult(
  requestedAgentId: string | null,
  storedAgentId: string | null | undefined,
): AssignmentResult {
  const assignedAgentId = storedAgentId ?? null;
  return {
    assignedAgentId,
    rejected: assignedAgentId !== requestedAgentId,
  };
}

/**
 * Whether `actor` may set a conversation's assignee to `targetUserId`
 * (`null` = unassign). The single policy for both the API route and
 * the Inbox UI — the UI gates the dropdown with this, the route
 * enforces it server-side, so neither can drift.
 *
 *   - owner / admin (`canManageMembers`): anyone, including
 *     unassigning someone else's chat. Reassigning others is an
 *     admin+ power only.
 *   - agent: claim only — assign to themselves, or release a chat
 *     they own (or nobody owns; that unassign is a no-op). They
 *     cannot take a teammate's chat or hand a chat to a teammate.
 *   - viewer: read-only, never assigns.
 *
 * `currentAssigneeId` is the conversation's assignee right now; it
 * only matters for the agent unassign case.
 */
export function canAssignConversation(
  role: AccountRole,
  actorUserId: string,
  targetUserId: string | null,
  currentAssigneeId: string | null,
): boolean {
  if (canManageMembers(role)) return true;
  if (role !== "agent") return false;
  if (targetUserId !== null) return targetUserId === actorUserId;
  return currentAssigneeId === null || currentAssigneeId === actorUserId;
}
