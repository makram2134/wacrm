// POST /api/deals/[id]/analyze — "Send to AI".
//
// Runs the deterministic relevance analysis over the CRM + chats
// and refines it with the account's AI provider. Records the
// ranked list as pending_review — the user reviews and approves
// before anything is sent, UNLESS both the account auto-send
// setting and this deal's auto_send are on (then it sends
// immediately and the response says autoSent: true).

import { after, NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { deliverBroadcast } from '@/lib/whatsapp/broadcast-core';
import { analyzeDeal, DealError } from '@/lib/deals/service';

export const maxDuration = 60;

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const { id } = await params;
    const result = await analyzeDeal(supabase, accountId, userId, id);
    const plan = result.plan;
    if (result.autoSent && plan) {
      after(() => deliverBroadcast(supabase, plan));
    }
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof DealError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    return toErrorResponse(error);
  }
}
