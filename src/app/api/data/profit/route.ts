import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getProfitReport, validateServiceCost } from '@/lib/data/profit';

/**
 * GET /api/data/profit — revenue (non-cancelled orders) minus
 * manual per-service costs. Costs are entered by the admin (POST
 * below); there is no automatic cost source, so services without
 * an entered cost report profit as null and are listed under
 * totals.services_missing_cost.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const report = await getProfitReport(supabase, accountId);
    return NextResponse.json(report);
  } catch (error) {
    return toErrorResponse(error);
  }
}

/**
 * POST /api/data/profit — upsert one manual service cost
 * (admin only). Body: { service_name, cost_rs }.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const body = await request.json().catch(() => ({}));
    const validated = validateServiceCost(body ?? {});
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 });
    }
    const { error } = await supabase.from('service_costs').upsert(
      {
        account_id: accountId,
        service_name: validated.service_name,
        cost_rs: validated.cost_rs,
      },
      { onConflict: 'account_id,service_name' }
    );
    if (error) throw new Error(error.message);
    return NextResponse.json({
      service_name: validated.service_name,
      cost_rs: validated.cost_rs,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
