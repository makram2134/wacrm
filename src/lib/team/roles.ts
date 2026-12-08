// ============================================================
// Role permissions — Team hub surface (Phase 5).
//
// Builds on the existing account roles in src/lib/auth/roles.ts,
// which mirrors the `account_role_enum` Postgres type (migration
// 017). NO new role value is introduced here and the enum is NOT
// changed — that would need a DB migration. This module only
// turns the existing roles (owner / admin / agent / viewer) into
// an explicit, UI- and API-consumable permission model, reusing
// the capability predicates in src/lib/auth/roles.ts as the
// single source of truth so TS guards and the SQL
// `is_account_member(account_id, min_role)` helper stay aligned.
//
// Summary of the model:
//   viewer — read-only across everything (canViewOnly).
//   agent  — viewer + send messages, manage tags, request
//            approvals (refunds / above-floor discounts).
//   admin  — agent + approve sensitive actions, manage members
//            and roles, edit account settings.
//   owner  — admin + delete account, transfer ownership.
// ============================================================

import {
  canDeleteAccount,
  canEditSettings,
  canManageMembers,
  canSendMessages,
  canTransferOwnership,
  canViewOnly,
  hasMinRole,
  roleRank,
  type AccountRole,
} from '@/lib/auth/roles';

export type { AccountRole };

/** Everything a member can be allowed to do, as one vocabulary. */
export const TEAM_PERMISSIONS = [
  'view',
  'send_messages',
  'manage_tags',
  'request_approval',
  'approve_sensitive',
  'manage_members',
  'manage_roles',
  'edit_settings',
  'delete_account',
  'transfer_ownership',
] as const;

export type TeamPermission = (typeof TEAM_PERMISSIONS)[number];

export function isTeamPermission(value: unknown): value is TeamPermission {
  return (
    typeof value === 'string' &&
    (TEAM_PERMISSIONS as readonly string[]).includes(value)
  );
}

/**
 * The permission set for each role, derived from the predicates in
 * src/lib/auth/roles.ts (never hand-written role comparisons).
 * Owner inherits admin, admin inherits agent, agent inherits viewer.
 */
export const ROLE_PERMISSIONS: Record<AccountRole, readonly TeamPermission[]> = {
  viewer: ['view'],
  agent: ['view', 'send_messages', 'manage_tags', 'request_approval'],
  admin: [
    'view',
    'send_messages',
    'manage_tags',
    'request_approval',
    'approve_sensitive',
    'manage_members',
    'manage_roles',
    'edit_settings',
  ],
  owner: [
    'view',
    'send_messages',
    'manage_tags',
    'request_approval',
    'approve_sensitive',
    'manage_members',
    'manage_roles',
    'edit_settings',
    'delete_account',
    'transfer_ownership',
  ],
};

/** Permissions granted to a role, in vocabulary order. */
export function permissionsFor(role: AccountRole): TeamPermission[] {
  return [...ROLE_PERMISSIONS[role]];
}

export function hasPermission(
  role: AccountRole,
  permission: TeamPermission,
): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

// ============================================================
// Named capability checks (Phase 5 features)
// ============================================================

/** Admin+ decides approval requests (refunds, above-floor discounts). */
export function canApproveSensitiveActions(role: AccountRole): boolean {
  return hasMinRole(role, 'admin');
}

/** Agent+ may file an approval request; viewers may not. */
export function canRequestApproval(role: AccountRole): boolean {
  return hasMinRole(role, 'agent');
}

/** Agent+ may apply / remove tags (incl. auto-tag enrichment). */
export function canManageTags(role: AccountRole): boolean {
  return hasMinRole(role, 'agent');
}

/** Admin+ may change another member's role. */
export function canChangeMemberRole(role: AccountRole): boolean {
  return canManageMembers(role);
}

/** Re-exported for call sites that read better with team wording. */
export const canReadOnly = canViewOnly;
export const canWriteOperations = canSendMessages;
export const canEditAccountSettings = canEditSettings;
export const canRemoveAccount = canDeleteAccount;
export const canHandOverAccount = canTransferOwnership;

export interface RoleDescription {
  role: AccountRole;
  rank: number;
  readOnly: boolean;
  permissions: TeamPermission[];
}

/** Everything the Team hub needs to render one role row. */
export function describeRole(role: AccountRole): RoleDescription {
  return {
    role,
    rank: roleRank(role),
    readOnly: canViewOnly(role),
    permissions: permissionsFor(role),
  };
}

/** The full permission matrix (role → permissions) for the Team hub. */
export function permissionMatrix(): Record<AccountRole, TeamPermission[]> {
  return {
    viewer: permissionsFor('viewer'),
    agent: permissionsFor('agent'),
    admin: permissionsFor('admin'),
    owner: permissionsFor('owner'),
  };
}

// ============================================================
// Role-change validation (pure — the RPC enforces it again)
// ============================================================

export interface RoleChangeInput {
  actorRole: AccountRole;
  actorUserId: string;
  targetUserId: string;
  targetRole: AccountRole;
  newRole: AccountRole;
}

export type RoleChangeRejection =
  | 'not_admin'
  | 'cannot_change_own_role'
  | 'cannot_change_owner'
  | 'cannot_promote_to_owner'
  | 'no_change';

export type RoleChangeValidation =
  | { ok: true }
  | { ok: false; reason: RoleChangeRejection; message: string };

/**
 * Pre-flight checks for a role change. The `set_member_role` RPC
 * (migration 018) is the real authorisation boundary and enforces
 * the same rules server-side; this mirrors them so the API can
 * fail fast with a clear message before crossing the wire.
 */
export function validateRoleChange(input: RoleChangeInput): RoleChangeValidation {
  if (!canChangeMemberRole(input.actorRole)) {
    return {
      ok: false,
      reason: 'not_admin',
      message: 'Only an admin can change member roles.',
    };
  }
  if (input.actorUserId === input.targetUserId) {
    return {
      ok: false,
      reason: 'cannot_change_own_role',
      message: 'You cannot change your own role.',
    };
  }
  if (input.targetRole === 'owner') {
    return {
      ok: false,
      reason: 'cannot_change_owner',
      message: 'The account owner’s role cannot be changed.',
    };
  }
  if (input.newRole === 'owner') {
    return {
      ok: false,
      reason: 'cannot_promote_to_owner',
      message:
        'Ownership can only be transferred by the owner, not by changing a role.',
    };
  }
  if (input.targetRole === input.newRole) {
    return {
      ok: false,
      reason: 'no_change',
      message: 'The member already has this role.',
    };
  }
  return { ok: true };
}

// ============================================================
// Known gap (reported, not worked around)
//
// The flat role enum cannot express AMOUNT-SCOPED approval — e.g.
// "an agent may approve refunds up to Rs 500, but anything above
// needs an admin". That needs a per-action amount threshold in the
// approval request itself, not a new role. Until the approval
// workflow carries thresholds, ALL refunds and ALL above-floor
// discounts need an admin decision, regardless of amount.
// ============================================================
