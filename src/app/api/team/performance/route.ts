import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  clampPerformanceDays,
  getAgentPerformance,
} from '@/lib/team/performance';

/**
 * GET /api/team/performance?days=30 — per-agent stats for the
 * window: replies sent, orders created, average first-response
 * time. Computed from existing messages/orders/conversations;
 * `days` clamps to 1..90 (default 30).
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const daysParam = new URL(request.url).searchParams.get('days');
    const days = clampPerformanceDays(
      daysParam === null ? undefined : Number(daysParam)
    );
    const result = await getAgentPerformance(supabase, accountId, days);
    return NextResponse.json(result);
  } catch (error) {
    return toErrorResponse(error);
  }
}
