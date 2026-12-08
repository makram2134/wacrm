import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { loadAiConfig } from '@/lib/ai/config';
import { buildConversationContext } from '@/lib/ai/context';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { logAiUsage } from '@/lib/ai/usage';
import { AiError } from '@/lib/ai/types';
import {
  canTransferConversation,
  executeTransfer,
  generateTransferSummary,
  listTransfers,
  validateTransferInput,
} from '@/lib/team/transfer';
import { isAccountMember } from '@/lib/team/notes';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/team/transfer — list the account's transfers, newest
 * first. Optional ?conversation_id=<id> narrows to one chat.
 *
 * POST /api/team/transfer — hand a chat to a teammate (agent+).
 * Body: { conversation_id, to_user_id, summary?, generate_summary? }.
 *   - `summary` is a hand-written handover note, used as-is.
 *   - `generate_summary: true` asks the AI to summarise the chat
 *     (same one-paragraph summariser as the AI summary panel);
 *     it needs a configured AI key and fails closed (400/502)
 *     instead of transferring without a summary.
 *   - Neither: the transfer is recorded with no summary.
 *
 * Only `conversations.assigned_agent_id` is written, plus one
 * `chat_transfers` row. Messages and AI state are never touched.
 * Owner/admin may transfer anyone's chat; an agent may transfer
 * only a chat they currently own. The target must be a member.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const conversationId =
      new URL(request.url).searchParams.get('conversation_id') ?? undefined;

    const transfers = await listTransfers(supabase, accountId, conversationId);
    return NextResponse.json({ transfers });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId, role } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    const validated = validateTransferInput(body);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 }
      );
    }
    const input = validated.transfer;

    const { data: conversation, error: convErr } = await supabase
      .from('conversations')
      .select('id, assigned_agent_id')
      .eq('id', input.conversation_id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (convErr) {
      console.error('[team/transfer] conversation lookup error:', convErr);
      return NextResponse.json(
        { error: 'failed to load conversation' },
        { status: 500 }
      );
    }
    if (!conversation) {
      return NextResponse.json(
        { error: 'conversation not found' },
        { status: 404 }
      );
    }
    const currentAssignee =
      (conversation as { assigned_agent_id?: string | null })
        .assigned_agent_id ?? null;

    if (!canTransferConversation(role, userId, currentAssignee)) {
      return NextResponse.json(
        { error: 'you can only transfer a chat you own' },
        { status: 403 }
      );
    }

    if (!(await isAccountMember(supabase, accountId, input.to_user_id))) {
      return NextResponse.json(
        { error: 'transfer target is not a member of this account' },
        { status: 400 }
      );
    }

    let summary = input.summary ?? null;
    if (summary === null && input.generate_summary) {
      const config = await loadAiConfig(supabase, accountId).catch((err) => {
        console.error('[team/transfer] loadAiConfig error:', err);
        throw new AiError('AI key could not be read', {
          code: 'key_decrypt_failed',
          status: 400,
        });
      });
      if (!config) {
        return NextResponse.json(
          { error: 'AI is not configured', code: 'ai_not_configured' },
          { status: 400 }
        );
      }

      const messages = await buildConversationContext(
        supabase,
        input.conversation_id
      );
      if (messages.length === 0) {
        return NextResponse.json(
          { error: 'no messages to summarise', code: 'no_messages' },
          { status: 400 }
        );
      }

      const { summary: generated, usage } = await generateTransferSummary({
        config,
        messages,
      });
      if (!generated) {
        return NextResponse.json(
          { error: 'summary generation failed', code: 'summary_empty' },
          { status: 502 }
        );
      }
      summary = generated;

      // Record spend on the account's BYO key, same as the AI
      // summary panel: a summary is logged as a draft (agent-side
      // generation). Best-effort + fire-and-forget.
      try {
        void logAiUsage(supabaseAdmin(), {
          accountId,
          conversationId: input.conversation_id,
          mode: 'draft',
          provider: config.provider,
          model: config.model,
          usage,
        });
      } catch (logErr) {
        console.error('[team/transfer] usage log skipped:', logErr);
      }
    }

    const result = await executeTransfer(
      supabase,
      accountId,
      input,
      summary,
      currentAssignee
    );
    return NextResponse.json(
      {
        transfer: result.transfer,
        assigned_agent_id: result.assignedAgentId,
        rejected: result.rejected,
      },
      { status: 201 }
    );
  } catch (error) {
    if (error instanceof AiError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status }
      );
    }
    if (isMissingTableError(error)) {
      return NextResponse.json(
        { error: 'chat transfer is not available yet' },
        { status: 500 }
      );
    }
    return toErrorResponse(error);
  }
}
