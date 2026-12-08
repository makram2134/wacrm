/**
 * GET /api/marketing/competitors — list the account's competitor
 * price watches, each with its matched verified store price and
 * the comparison against it (feature 12).
 *
 * POST /api/marketing/competitors — add a competitor (admin only).
 * Body: { name, website_url, service_name }. The URL must be a
 * public http(s) page; nothing is ever fetched behind a login.
 *
 * Fail-open: when migration 076 is not applied yet the competitors
 * table is missing and GET returns `{ competitors: [] }`, never a
 * 500. POST then fails with a 500 explaining the table is not
 * available yet (same shape as the sales settings route).
 */
import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { isMissingTableError } from '@/lib/sales/db'
import { getStorePrices, lookupStorePrice } from '@/lib/store-prices'
import {
  compareWithStorePrice,
  isPublicHttpUrl,
  type PriceComparison,
} from '@/lib/marketing/competitors'

export interface CompetitorResponse {
  id: string
  name: string
  website_url: string
  service_name: string
  current_price_rs: number | null
  last_checked_at: string | null
  created_at: string
  updated_at: string
  /** Always the public page the price was observed on. */
  source_url: string
  /** Verified store service matched by name, or null when unmatched. */
  store_service_name: string | null
  /** Lowest verified store tier in Rs, or null when unmatched. */
  store_price_rs: number | null
  /** Comparison vs the lowest store tier, or null when unmatched / unpriced. */
  comparison: PriceComparison | null
}

interface CompetitorRow {
  id: string
  name: string
  website_url: string
  service_name: string
  current_price_rs: number | string | null
  last_checked_at: string | null
  created_at: string
  updated_at: string
}

function toNumber(value: number | string | null): number | null {
  if (value === null || value === undefined) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function validateCompetitorBody(body: unknown): {
  ok: true
  name: string
  website_url: string
  service_name: string
} | { ok: false; error: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'body must be a JSON object' }
  }
  const { name, website_url, service_name } = body as Record<string, unknown>
  if (typeof name !== 'string' || !name.trim()) {
    return { ok: false, error: 'name is required' }
  }
  if (!isPublicHttpUrl(website_url)) {
    return { ok: false, error: 'website_url must be a public http(s) URL' }
  }
  if (typeof service_name !== 'string' || !service_name.trim()) {
    return { ok: false, error: 'service_name is required' }
  }
  return {
    ok: true,
    name: name.trim(),
    website_url: (website_url as string).trim(),
    service_name: service_name.trim(),
  }
}

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent')

    const { data, error } = await supabase
      .from('competitors')
      .select('id, name, website_url, service_name, current_price_rs, last_checked_at, created_at, updated_at')
      .eq('account_id', accountId)
      .order('created_at', { ascending: true })
    if (error) {
      if (isMissingTableError(error)) return NextResponse.json({ competitors: [] })
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    const entries = await getStorePrices()
    const competitors: CompetitorResponse[] = ((data ?? []) as CompetitorRow[]).map((row) => {
      const currentPrice = toNumber(row.current_price_rs)
      const storeEntry = lookupStorePrice(entries, row.service_name)
      const storePrice = storeEntry ? storeEntry.prices[0] : null
      return {
        id: row.id,
        name: row.name,
        website_url: row.website_url,
        service_name: row.service_name,
        current_price_rs: currentPrice,
        last_checked_at: row.last_checked_at,
        created_at: row.created_at,
        updated_at: row.updated_at,
        source_url: row.website_url,
        store_service_name: storeEntry ? storeEntry.name : null,
        store_price_rs: storePrice,
        comparison:
          currentPrice !== null && storePrice !== null
            ? compareWithStorePrice(currentPrice, storePrice)
            : null,
      }
    })
    return NextResponse.json({ competitors })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin')

    const body = await request.json().catch(() => null)
    const validated = validateCompetitorBody(body)
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }

    const { data, error } = await supabase
      .from('competitors')
      .insert({
        account_id: accountId,
        name: validated.name,
        website_url: validated.website_url,
        service_name: validated.service_name,
      })
      .select()
      .single()
    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'competitor price watch is not available yet' },
          { status: 500 },
        )
      }
      return NextResponse.json({ error: error.message }, { status: 500 })
    }
    return NextResponse.json({ competitor: data }, { status: 201 })
  } catch (error) {
    return toErrorResponse(error)
  }
}
