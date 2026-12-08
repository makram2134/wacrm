/**
 * GET /api/marketing/forecast — seasonal demand forecast (feature 13).
 *
 * Pure estimate from past order history: for each service, orders
 * in the 30 days before the last occurrence of the next festival vs
 * the service's baseline monthly average. See
 * src/lib/marketing/forecast.ts for the exact definition.
 *
 * Fail-open: a missing orders table returns an empty forecast
 * (services: []), never a 500.
 */
import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { isMissingTableError } from '@/lib/sales/db'
import { computeForecast, FESTIVAL_DATES } from '@/lib/marketing/forecast'

const ORDERS_SCAN_LIMIT = 10000

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent')

    const { data, error } = await supabase
      .from('orders')
      .select('service_name, created_at, status')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(ORDERS_SCAN_LIMIT)
    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(computeForecast([], FESTIVAL_DATES))
      }
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json(
      computeForecast(
        (data ?? []) as { service_name: string; created_at: string; status?: string | null }[],
        FESTIVAL_DATES,
      ),
    )
  } catch (error) {
    return toErrorResponse(error)
  }
}
