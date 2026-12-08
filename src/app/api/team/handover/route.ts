import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  acknowledgeHandover,
  collectOpenChats,
  collectPendingOrders,
  createHandover,
  findInvalidHandoverIds,
  listHandovers,
  validateHandoverInput,
} from '@/lib/team/handover';
import { isAccountMember } from '@/lib/team/notes';
import { isMissingTableError } from '@/lib/sales/db';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * GET /api/team/handover — list the account's handovers, newest
 * first. Optional filters:
 *   ?to=me        → handovers addressed to the caller;
 *   ?pending=1    → only unacknowledged handovers (Team hub queue).
 *
 * POST /api/team/handover — end-of-shift handover (agent+).
 * Body: { to_user_id?, open_conversation_ids?, pending_order_ids?, note? }.
 * Omitted id lists are auto-collected (the outgoing agent's open
 * chats; the account's pending orders). The recipient, when named,
 * must be an account member. A handover is a record only — it never
 * reassigns chats or changes orders.
 *
 * PATCH /api/team/handover — acknowledge a handover.
 * Body: { handover_id }. Only the named recipient (or any agent
 * for an open handover) may acknowledge.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const params = new URL(request.url).searchParams;

    const handovers = await listHandovers(supabase, accountId, {
      toUserId:
        params.get('to') === 'me' ? userId : undefined,
      onlyUnacknowledged: params.get('pending') === '1',
    });
    return NextResponse.json({ handovers });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    if (!isRecord(body)) {
      return NextResponse.json(
        { error: 'handover must be a JSON object' },
        { status: 400 }
      );
    }

    // Omitted snapshots are auto-collected; explicitly passed
    // lists are used as-is.
    const effective: Record<string, unknown> = { ...body };
    if (effective.open_conversation_ids === undefined) {
      effective.open_conversation_ids = await collectOpenChats(
        supabase,
        accountId,
        userId
      );
    }
    if (effective.pending_order_ids === undefined) {
      effective.pending_order_ids = await collectPendingOrders(
        supabase,
        accountId
      );
    }

    const validated = validateHandoverInput(effective);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 }
      );
    }
    const input = validated.handover;

    if (input.to_user_id !== null && input.to_user_id !== undefined) {
      if (!(await isAccountMember(supabase, accountId, input.to_user_id))) {
        return NextResponse.json(
          { error: 'handover recipient is not a member of this account' },
          { status: 400 }
        );
      }
    }

    const invalid = await findInvalidHandoverIds(
      supabase,
      accountId,
      input.open_conversation_ids ?? [],
      input.pending_order_ids ?? []
    );
    if (invalid.conversations.length > 0 || invalid.orders.length > 0) {
      return NextResponse.json(
        {
          error: `unknown or not-pending ids: ${[
            ...invalid.conversations,
            ...invalid.orders,
          ].join(', ')}`,
        },
        { status: 400 }
      );
    }

    const handover = await createHandover(
      supabase,
      accountId,
      userId,
      input
    );
    return NextResponse.json({ handover }, { status: 201 });
  } catch (error) {
    if (isMissingTableError(error)) {
      return NextResponse.json(
        { error: 'shift handover is not available yet' },
        { status: 500 }
      );
    }
    return toErrorResponse(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    const handoverId =
      isRecord(body) && typeof body.handover_id === 'string'
        ? body.handover_id.trim()
        : '';
    if (!handoverId) {
      return NextResponse.json(
        { error: 'handover_id is required' },
        { status: 400 }
      );
    }

    const handover = await acknowledgeHandover(
      supabase,
      accountId,
      handoverId,
      userId
    );
    if (!handover) {
      return NextResponse.json(
        { error: 'handover not found, already acknowledged, or not addressed to you' },
        { status: 404 }
      );
    }
    return NextResponse.json({ handover });
  } catch (error) {
    if (isMissingTableError(error)) {
      return NextResponse.json(
        { error: 'shift handover is not available yet' },
        { status: 500 }
      );
    }
    return toErrorResponse(error);
  }
}
