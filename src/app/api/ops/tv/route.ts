import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getTvStats } from '@/lib/ops/tv-stats';

/**
 * GET /api/ops/tv — TV dashboard stats for today
 * (Asia/Karachi): non-cancelled orders + revenue (stored
 * total_rs only), open chats, and AI-handled message count.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const stats = await getTvStats(supabase, accountId);
    return NextResponse.json(stats);
  } catch (error) {
    return toErrorResponse(error);
  }
}
