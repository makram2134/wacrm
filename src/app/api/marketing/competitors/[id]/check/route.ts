/**
 * POST /api/marketing/competitors/[id]/check — check a competitor's
 * public page right now (admin only, feature 12).
 *
 * Fetches the stored `website_url` server-side (10s timeout, browser
 * User-Agent, http(s) only, no login of any kind), extracts the Rs
 * price near the service name, inserts a `competitor_price_history`
 * row and updates the competitor — but only when a price was
 * actually found. A page that loads with no attributable price
 * still stamps `last_checked_at` and returns `price_rs: null` with
 * a note, so the agent can open the source URL and check by eye.
 *
 * A fetch/HTTP failure is a 502 and updates nothing. A missing
 * competitors table (migration 076 not applied yet) is a 500.
 */
import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { isMissingTableError } from '@/lib/sales/db'
import { checkCompetitorPrice } from '@/lib/marketing/competitors'

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('admin')
    const { id } = await params

    const { data: competitor, error: loadError } = await supabase
      .from('competitors')
      .select('id, name, website_url, service_name, current_price_rs, last_checked_at')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle()
    if (loadError) {
      if (isMissingTableError(loadError)) {
        return NextResponse.json(
          { error: 'competitor price watch is not available yet' },
          { status: 500 },
        )
      }
      return NextResponse.json({ error: loadError.message }, { status: 500 })
    }
    if (!competitor) {
      return NextResponse.json({ error: 'competitor not found' }, { status: 404 })
    }

    const checkedAt = new Date().toISOString()
    let check: Awaited<ReturnType<typeof checkCompetitorPrice>>
    try {
      check = await checkCompetitorPrice(
        competitor.website_url as string,
        competitor.service_name as string,
      )
    } catch (err) {
      // Fetch failure: report it, update nothing.
      return NextResponse.json(
        {
          error: err instanceof Error ? err.message : 'competitor page fetch failed',
          source_url: competitor.website_url,
        },
        { status: 502 },
      )
    }

    const updates: Record<string, unknown> = { last_checked_at: checkedAt }
    if (check.priceRs !== null) {
      updates.current_price_rs = check.priceRs
      const { error: historyError } = await supabase.from('competitor_price_history').insert({
        competitor_id: competitor.id,
        price_rs: check.priceRs,
        checked_at: checkedAt,
        source_url: check.sourceUrl,
      })
      if (historyError) {
        if (isMissingTableError(historyError)) {
          return NextResponse.json(
            { error: 'competitor price history is not available yet' },
            { status: 500 },
          )
        }
        return NextResponse.json({ error: historyError.message }, { status: 500 })
      }
    }

    const { data: updated, error: updateError } = await supabase
      .from('competitors')
      .update({ ...updates, updated_at: checkedAt })
      .eq('id', competitor.id)
      .eq('account_id', accountId)
      .select()
      .single()
    if (updateError) {
      return NextResponse.json({ error: updateError.message }, { status: 500 })
    }

    return NextResponse.json({
      competitor: updated,
      price_rs: check.priceRs,
      source_url: check.sourceUrl,
      checked_at: checkedAt,
      ...(check.note ? { note: check.note } : {}),
    })
  } catch (error) {
    return toErrorResponse(error)
  }
}
