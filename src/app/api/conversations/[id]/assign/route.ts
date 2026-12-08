import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  canAssignConversation,
  resolveAssignmentResult,
} from '@/lib/inbox/assignment';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

type Params = { params: Promise<{ id: string }> };

async function loadConversation(
  supabase: Awaited<ReturnType<typeof requireRole>>['supabase'],
  accountId: string,
  id: string
) {
  return supabase
    .from('conversations')
    .select('id, assigned_agent_id')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle();
}

/**
 * POST /api/conversations/[id]/assign  (agent+)
 *
 * Body: { assigned_agent_id: <member user id> | null }
 *   - a member id assigns the conversation to that teammate;
 *   - null unassigns it.
 *
 * This is the server-side counterpart of the thread-header Assign
 * dropdown, which used to write `assigned_agent_id` straight from
 * the browser. The direct write could not enforce WHO may assign
 * WHOM — any agent could hand a chat to anyone. The route enforces
 * the `canAssignConversation` policy instead:
 *
 *   - owner / admin: assign anyone, unassign anyone;
 *   - agent: claim for themselves, or release a chat they own
 *     (or nobody owns);
 *   - viewer: blocked by `requireRole('agent')` before we get here.
 *
 * The target must be a member of the caller's account (checked
 * against `profiles`); a removed teammate 400s instead of silently
 * assigning into the void. The DB trigger
 * `enforce_conversation_assignee_membership` is the second line of
 * defence — if the target stopped being a member between the check
 * and the write, it keeps the previous assignee (or clears it) and
 * the response reports `rejected: true`, mirroring the thread's
 * previous behaviour.
 *
 * Only `assigned_agent_id` is written. The AI flags are untouched:
 * assigning makes the bot stand down for the thread by design
 * (`isAiToggleOn` returns false for an assigned chat unless it is
 * pinned on or Support-mode), and the `assign_conversation`
 * automation step writes the same single column — this route cannot
 * break the AI toggle, auto-reply, or automations because it never
 * touches their state.
 */
export async function POST(request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId, role } = await requireRole('agent');
    const { id } = await params;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const { assigned_agent_id } = body as { assigned_agent_id?: unknown };

    if (
      assigned_agent_id !== null &&
      (typeof assigned_agent_id !== 'string' || assigned_agent_id.trim() === '')
    ) {
      return NextResponse.json(
        { error: t('assignConversation.assigneeRequired') },
        { status: 400 }
      );
    }
    const target =
      assigned_agent_id === null ? null : (assigned_agent_id as string);

    const { data: conversation, error: loadError } = await loadConversation(
      supabase,
      accountId,
      id
    );
    if (loadError || !conversation) {
      return NextResponse.json(
        { error: t('assignConversation.conversationNotFound') },
        { status: 404 }
      );
    }
    const currentAssignee =
      (conversation as { assigned_agent_id?: string | null })
        .assigned_agent_id ?? null;

    if (!canAssignConversation(role, userId, target, currentAssignee)) {
      return NextResponse.json(
        { error: t('assignConversation.notAllowed') },
        { status: 403 }
      );
    }

    if (target !== null) {
      const { data: member, error: memberError } = await supabase
        .from('profiles')
        .select('user_id')
        .eq('user_id', target)
        .eq('account_id', accountId)
        .maybeSingle();
      if (memberError || !member) {
        return NextResponse.json(
          { error: t('assignConversation.assigneeNotMember') },
          { status: 400 }
        );
      }
    }

    const { data: updated, error: updateError } = await supabase
      .from('conversations')
      .update({ assigned_agent_id: target })
      .eq('id', id)
      .eq('account_id', accountId)
      .select('assigned_agent_id')
      .single();

    if (updateError) {
      console.error(
        '[conversations/assign] DB update failed:',
        updateError.message
      );
      return NextResponse.json(
        { error: t('assignConversation.updateFailed') },
        { status: 500 }
      );
    }

    const { assignedAgentId, rejected } = resolveAssignmentResult(
      target,
      (updated as { assigned_agent_id?: string | null } | null)
        ?.assigned_agent_id
    );

    return NextResponse.json({
      success: true,
      conversation_id: id,
      assigned_agent_id: assignedAgentId,
      rejected,
    });
  } catch (error) {
    console.error('Error in conversation assign POST:', error);
    return toErrorResponse(error);
  }
}
