import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import {
  canChangeShift,
  isShiftStatus,
  listTeamMembers,
  setShiftStatus,
} from '@/lib/team/shift-status';

/**
 * GET /api/team/shifts — every member with their shift status.
 *
 * POST /api/team/shifts — set a shift status (agent+).
 * Body: { status: 'available' | 'busy' | 'offline', user_id? }.
 * `user_id` defaults to the caller; setting someone else's status
 * is owner/admin only.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const members = await listTeamMembers(supabase, accountId);
    return NextResponse.json({ members });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId, role } = await requireRole('agent');

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const record =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};

    if (!isShiftStatus(record.status)) {
      return NextResponse.json(
        { error: "status must be 'available', 'busy' or 'offline'" },
        { status: 400 }
      );
    }
    const target =
      typeof record.user_id === 'string' && record.user_id
        ? record.user_id
        : userId;

    if (!canChangeShift(role, userId, target)) {
      return NextResponse.json(
        { error: 'You can only change your own shift status' },
        { status: 403 }
      );
    }

    try {
      await setShiftStatus(supabase, accountId, target, record.status);
    } catch (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'Shift status is not available yet' },
          { status: 500 }
        );
      }
      throw error;
    }

    return NextResponse.json({
      success: true,
      user_id: target,
      status: record.status,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
