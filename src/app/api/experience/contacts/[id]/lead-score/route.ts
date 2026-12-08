import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getLeadScore } from '@/lib/experience/lead-scoring';

/**
 * GET /api/experience/contacts/[id]/lead-score — hot/warm/cold score
 * for one contact, plus the VIP flag and verified-buyer state (one
 * call feeds the sidebar badges). Computed on read, never stored.
 * Missing orders/messages tables read as zero, never a 500.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const score = await getLeadScore(supabase, accountId, id);
    return NextResponse.json({ leadScore: score });
  } catch (error) {
    return toErrorResponse(error);
  }
}
