// ============================================================
// /api/team/roles
//
// GET   — the caller's role + permissions, and the full
//         role → permission matrix for the Team hub. Any member
//         can read it (viewers need to know they are read-only).
// PATCH — change a member's role. Admin+ only.
//
// The mutation does NOT invent a second role-change path: it
// validates with src/lib/team/roles.ts (validateRoleChange) and
// then calls the same SECURITY DEFINER RPC the Members tab uses
// (`set_member_role`, migration 018), which is the real
// authorisation boundary (caller must be admin+, target must be
// in the caller's account, target can't be the owner, can't be
// self, can't promote to owner).
// ============================================================

import { NextResponse } from 'next/server';
import type { PostgrestError } from '@supabase/supabase-js';

import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { isAccountRole } from '@/lib/auth/roles';
import {
  describeRole,
  permissionMatrix,
  validateRoleChange,
} from '@/lib/team/roles';
import {
  RATE_LIMITS,
  checkRateLimit,
  rateLimitResponse,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    return NextResponse.json({
      ...describeRole(ctx.role),
      matrix: permissionMatrix(),
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

function rpcErrorToResponse(err: PostgrestError): NextResponse {
  if (err.code === '42501') {
    return NextResponse.json({ error: err.message }, { status: 403 });
  }
  if (err.code === '22023') {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
  console.error('[PATCH /api/team/roles] unexpected RPC error:', err);
  return NextResponse.json(
    { error: t('account.members.updateFailed') },
    { status: 500 },
  );
}

export async function PATCH(request: Request) {
  try {
    const ctx = await requireRole('admin');

    const limit = checkRateLimit(
      `admin:teamRole:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      user_id?: unknown;
      role?: unknown;
    } | null;

    if (typeof body?.user_id !== 'string' || body.user_id.length === 0) {
      return NextResponse.json(
        { error: 'user_id is required.' },
        { status: 400 },
      );
    }
    if (!isAccountRole(body?.role)) {
      return NextResponse.json(
        { error: 'role must be owner, admin, agent or viewer.' },
        { status: 400 },
      );
    }

    // Target's current role, scoped to the caller's account.
    const { data: target, error: targetError } = await ctx.supabase
      .from('profiles')
      .select('account_role')
      .eq('account_id', ctx.accountId)
      .eq('user_id', body.user_id)
      .maybeSingle();

    if (targetError) {
      console.error('[PATCH /api/team/roles] profile lookup failed:', targetError);
      return NextResponse.json(
        { error: t('account.members.loadFailed') },
        { status: 500 },
      );
    }
    if (!target || !isAccountRole(target.account_role)) {
      return NextResponse.json(
        { error: 'Member not found.' },
        { status: 404 },
      );
    }

    const validation = validateRoleChange({
      actorRole: ctx.role,
      actorUserId: ctx.userId,
      targetUserId: body.user_id,
      targetRole: target.account_role,
      newRole: body.role,
    });
    if (!validation.ok) {
      return NextResponse.json(
        { error: validation.message },
        { status: 400 },
      );
    }

    const { error } = await ctx.supabase.rpc('set_member_role', {
      p_user_id: body.user_id,
      p_new_role: body.role,
    });

    if (error) return rpcErrorToResponse(error);

    return NextResponse.json({ ok: true, user_id: body.user_id, role: body.role });
  } catch (error) {
    return toErrorResponse(error);
  }
}
