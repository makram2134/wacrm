import { describe, it, expect } from 'vitest';

import {
  TEAM_PERMISSIONS,
  canApproveSensitiveActions,
  canChangeMemberRole,
  canManageTags,
  canRequestApproval,
  describeRole,
  hasPermission,
  isTeamPermission,
  permissionMatrix,
  permissionsFor,
  validateRoleChange,
} from './roles';

describe('permissionsFor / hasPermission', () => {
  it('viewer is read-only: view only', () => {
    expect(permissionsFor('viewer')).toEqual(['view']);
    expect(hasPermission('viewer', 'send_messages')).toBe(false);
    expect(hasPermission('viewer', 'manage_tags')).toBe(false);
    expect(hasPermission('viewer', 'request_approval')).toBe(false);
  });

  it('agent can operate but cannot approve or manage members', () => {
    const perms = permissionsFor('agent');
    expect(perms).toContain('send_messages');
    expect(perms).toContain('manage_tags');
    expect(perms).toContain('request_approval');
    expect(hasPermission('agent', 'approve_sensitive')).toBe(false);
    expect(hasPermission('agent', 'manage_members')).toBe(false);
    expect(hasPermission('agent', 'edit_settings')).toBe(false);
  });

  it('admin can approve and manage members but not delete the account', () => {
    expect(hasPermission('admin', 'approve_sensitive')).toBe(true);
    expect(hasPermission('admin', 'manage_roles')).toBe(true);
    expect(hasPermission('admin', 'edit_settings')).toBe(true);
    expect(hasPermission('admin', 'delete_account')).toBe(false);
    expect(hasPermission('admin', 'transfer_ownership')).toBe(false);
  });

  it('owner can do everything', () => {
    for (const perm of TEAM_PERMISSIONS) {
      expect(hasPermission('owner', perm)).toBe(true);
    }
  });

  it('permissions are a strict hierarchy: each role is a superset of the one below', () => {
    const chain = ['viewer', 'agent', 'admin', 'owner'] as const;
    for (let i = 1; i < chain.length; i++) {
      for (const perm of permissionsFor(chain[i - 1])) {
        expect(permissionsFor(chain[i])).toContain(perm);
      }
    }
  });
});

describe('named capability checks', () => {
  it('only admin+ can approve sensitive actions', () => {
    expect(canApproveSensitiveActions('viewer')).toBe(false);
    expect(canApproveSensitiveActions('agent')).toBe(false);
    expect(canApproveSensitiveActions('admin')).toBe(true);
    expect(canApproveSensitiveActions('owner')).toBe(true);
  });

  it('agent+ can request approval, viewer cannot', () => {
    expect(canRequestApproval('viewer')).toBe(false);
    expect(canRequestApproval('agent')).toBe(true);
  });

  it('agent+ can manage tags, viewer cannot', () => {
    expect(canManageTags('viewer')).toBe(false);
    expect(canManageTags('agent')).toBe(true);
  });

  it('only admin+ can change member roles', () => {
    expect(canChangeMemberRole('agent')).toBe(false);
    expect(canChangeMemberRole('admin')).toBe(true);
    expect(canChangeMemberRole('owner')).toBe(true);
  });
});

describe('describeRole / permissionMatrix', () => {
  it('viewer description is read-only', () => {
    const desc = describeRole('viewer');
    expect(desc.readOnly).toBe(true);
    expect(desc.rank).toBe(1);
    expect(desc.permissions).toEqual(['view']);
  });

  it('owner description has the top rank and is not read-only', () => {
    const desc = describeRole('owner');
    expect(desc.readOnly).toBe(false);
    expect(desc.rank).toBe(4);
  });

  it('matrix covers all four roles', () => {
    const matrix = permissionMatrix();
    expect(Object.keys(matrix).sort()).toEqual([
      'admin',
      'agent',
      'owner',
      'viewer',
    ]);
    expect(matrix.agent).toContain('request_approval');
  });

  it('isTeamPermission validates the vocabulary', () => {
    expect(isTeamPermission('approve_sensitive')).toBe(true);
    expect(isTeamPermission('super_admin')).toBe(false);
    expect(isTeamPermission(undefined)).toBe(false);
  });
});

describe('validateRoleChange', () => {
  const base = {
    actorRole: 'admin' as const,
    actorUserId: 'actor-1',
    targetUserId: 'target-1',
    targetRole: 'agent' as const,
    newRole: 'viewer' as const,
  };

  it('allows an admin to demote an agent', () => {
    expect(validateRoleChange(base)).toEqual({ ok: true });
  });

  it('rejects a non-admin actor', () => {
    const result = validateRoleChange({ ...base, actorRole: 'agent' });
    expect(result).toMatchObject({ ok: false, reason: 'not_admin' });
  });

  it('rejects changing your own role', () => {
    const result = validateRoleChange({ ...base, targetUserId: 'actor-1' });
    expect(result).toMatchObject({ ok: false, reason: 'cannot_change_own_role' });
  });

  it('rejects changing the owner’s role', () => {
    const result = validateRoleChange({ ...base, targetRole: 'owner' });
    expect(result).toMatchObject({ ok: false, reason: 'cannot_change_owner' });
  });

  it('rejects promoting anyone to owner', () => {
    const result = validateRoleChange({ ...base, newRole: 'owner' });
    expect(result).toMatchObject({
      ok: false,
      reason: 'cannot_promote_to_owner',
    });
  });

  it('rejects a no-op change', () => {
    const result = validateRoleChange({ ...base, newRole: 'agent' });
    expect(result).toMatchObject({ ok: false, reason: 'no_change' });
  });
});
