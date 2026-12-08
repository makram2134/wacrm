import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { canManageMembers } from '@/lib/auth/roles';
import { isMissingTableError } from '@/lib/sales/db';
import {
  autoAssignConversation,
  getRoutingSettings,
  updateRoutingSettings,
} from '@/lib/team/round-robin';
import { getOpenChatCounts } from '@/lib/team/workload';
import { listTeamMembers } from '@/lib/team/shift-status';

/**
 * GET /api/team/assign — routing settings + who is currently
 * eligible for a new chat (available and under the cap).
 *
 * POST /api/team/assign — two shapes, both agent+:
 *   { conversation_id }  — auto-assign one unassigned chat via
 *     round-robin. Never reassigns an assigned chat; never touches
 *     the webhook or AI auto-reply path.
 *   { enabled: boolean } — admin-only: turn routing on/off.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const [settings, members, openCounts] = await Promise.all([
      getRoutingSettings(supabase, accountId),
      listTeamMembers(supabase, accountId),
      getOpenChatCounts(supabase, accountId),
    ]);
    const eligible = members
      .filter(
        (m) =>
          m.status === 'available' &&
          (openCounts.get(m.user_id) ?? 0) < settings.max_open_chats
      )
      .map((m) => m.user_id);
    return NextResponse.json({ ...settings, eligible_user_ids: eligible });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, role } = await requireRole('agent');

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

    if (typeof record.enabled === 'boolean') {
      if (!canManageMembers(role)) {
        return NextResponse.json(
          { error: 'Only an admin can change routing settings' },
          { status: 403 }
        );
      }
      try {
        const settings = await updateRoutingSettings(supabase, accountId, {
          enabled: record.enabled,
        });
        return NextResponse.json({ success: true, ...settings });
      } catch (error) {
        if (isMissingTableError(error)) {
          return NextResponse.json(
            { error: 'Round-robin routing is not available yet' },
            { status: 500 }
          );
        }
        throw error;
      }
    }

    if (typeof record.conversation_id !== 'string' || !record.conversation_id) {
      return NextResponse.json(
        { error: 'conversation_id is required' },
        { status: 400 }
      );
    }

    const result = await autoAssignConversation(
      supabase,
      accountId,
      record.conversation_id
    );
    if (result.reason === 'conversation_not_found') {
      return NextResponse.json(
        { error: 'Conversation not found' },
        { status: 404 }
      );
    }
    return NextResponse.json({ success: result.assigned, ...result });
  } catch (error) {
    return toErrorResponse(error);
  }
}
