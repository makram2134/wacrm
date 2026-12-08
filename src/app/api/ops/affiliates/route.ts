import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getAffiliates } from '@/lib/ops/affiliates';

/**
 * GET /api/ops/affiliates — reseller / affiliate panel data:
 * every referrer (an affiliate IS a Phase 1 referrer) with
 * their referral code + share link, referred customers, and
 * those customers' non-cancelled orders / revenue. Computed
 * from the existing `referrals` table — no affiliates table.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const result = await getAffiliates(supabase, accountId);
    return NextResponse.json(result);
  } catch (error) {
    return toErrorResponse(error);
  }
}
