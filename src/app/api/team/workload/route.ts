import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { canManageMembers } from '@/lib/auth/roles';
import { isMissingTableError } from '@/lib/sales/db';
import {
  getRoutingSettings,
  updateRoutingSettings,
} from '@/lib/team/round-robin';
import { getWorkload, isValidMaxOpenChats } from '@/lib/team/workload';

/**
 * GET /api/team/workload — per-member open-chat counts against
 * the cap, plus the cap itself.
 *
 * POST /api/team/workload — admin-only: set the open-chat cap.
 * Body: { max_open_chats: 1..100 } (default 10).
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const settings = await getRoutingSettings(supabase, accountId);
    const workload = await getWorkload(
      supabase,
      accountId,
      settings.max_open_chats
    );
    return NextResponse.json(workload);
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, role } = await requireRole('agent');

    if (!canManageMembers(role)) {
      return NextResponse.json(
        { error: 'Only an admin can change the workload cap' },
        { status: 403 }
      );
    }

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

    if (!isValidMaxOpenChats(record.max_open_chats)) {
      return NextResponse.json(
        { error: 'max_open_chats must be an integer between 1 and 100' },
        { status: 400 }
      );
    }

    try {
      const settings = await updateRoutingSettings(supabase, accountId, {
        max_open_chats: record.max_open_chats,
      });
      return NextResponse.json({
        success: true,
        max_open_chats: settings.max_open_chats,
      });
    } catch (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'Workload settings are not available yet' },
          { status: 500 }
        );
      }
      throw error;
    }
  } catch (error) {
    return toErrorResponse(error);
  }
}
