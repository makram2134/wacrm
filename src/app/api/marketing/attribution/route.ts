/**
 * GET /api/marketing/attribution — Meta Ads tracking, inbound half
 * only (feature 14).
 *
 * Groups conversations that started from a click-to-WhatsApp ad
 * (conversations.ad_source_id, captured by the inbound webhook —
 * another worker's job) and left-joins orders via the contact, so
 * each ad source shows customers, orders and revenue in Rs.
 *
 * HONEST LIMIT: full ROAS needs the Meta Marketing API + a
 * connected ad account, which is NOT connected — there is no stored
 * Marketing API token. The response always carries
 * `adsApiConnected: false` with guidance to connect the ad account
 * in Meta Business Manager. These rows show which ads brought
 * customers in; they say nothing about ad spend.
 *
 * Fail-open: when migration 076 is not applied yet (no ad_* columns
 * on conversations) the response is `{ adsApiConnected: false,
 * rows: [] }` with the same note, never a 500. A missing orders
 * table likewise yields orders/revenue of 0 per source.
 */
import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { isMissingColumnError, isMissingTableError } from '@/lib/sales/db'

export const ADS_NOT_CONNECTED_NOTE =
  'Full return on ad spend needs the Meta Marketing API and a connected ad account, which is not connected yet. ' +
  'Connect the ad account in Meta Business Manager to see ad spend and ROAS. ' +
  'These rows only group inbound chats and orders by the ad that started them — they do not include ad spend.'

export interface AttributionRow {
  adSourceId: string
  customers: number
  orders: number
  revenueRs: number
}

const CONVERSATION_SCAN_LIMIT = 5000
const ORDER_SCAN_LIMIT = 10000

export function groupAttribution(
  conversations: { ad_source_id: string; contact_id: string }[],
  orders: { contact_id: string; total_rs: number | string | null; status?: string | null }[],
): AttributionRow[] {
  const contactsByAd = new Map<string, Set<string>>()
  for (const conv of conversations) {
    if (!conv.ad_source_id || !conv.contact_id) continue
    const set = contactsByAd.get(conv.ad_source_id) ?? new Set<string>()
    set.add(conv.contact_id)
    contactsByAd.set(conv.ad_source_id, set)
  }

  const contactToAd = new Map<string, string>()
  for (const [adSourceId, contacts] of contactsByAd) {
    for (const contactId of contacts) {
      // A contact's chats should all carry the same ad source; if
      // they somehow differ, the first one seen wins.
      if (!contactToAd.has(contactId)) contactToAd.set(contactId, adSourceId)
    }
  }

  const byAd = new Map<string, AttributionRow>()
  for (const [adSourceId, contacts] of contactsByAd) {
    byAd.set(adSourceId, { adSourceId, customers: contacts.size, orders: 0, revenueRs: 0 })
  }
  for (const order of orders) {
    if (order.status === 'cancelled') continue
    const adSourceId = contactToAd.get(order.contact_id)
    if (!adSourceId) continue
    const row = byAd.get(adSourceId)
    if (!row) continue
    row.orders += 1
    const amount = Number(order.total_rs)
    if (Number.isFinite(amount)) row.revenueRs += amount
  }

  return [...byAd.values()].sort((a, b) => b.revenueRs - a.revenueRs || b.orders - a.orders)
}

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent')

    const { data: convRows, error: convError } = await supabase
      .from('conversations')
      .select('ad_source_id, contact_id')
      .eq('account_id', accountId)
      .not('ad_source_id', 'is', null)
      .order('created_at', { ascending: false })
      .limit(CONVERSATION_SCAN_LIMIT)
    if (convError) {
      if (
        isMissingTableError(convError) ||
        // PGRST204 = PostgREST "column not in schema cache" — the
        // ad_* columns land with migration 076, which may not be
        // applied yet.
        convError.code === 'PGRST204' ||
        isMissingColumnError(convError)
      ) {
        return NextResponse.json({
          adsApiConnected: false,
          note: ADS_NOT_CONNECTED_NOTE,
          rows: [],
        })
      }
      return NextResponse.json({ error: convError.message }, { status: 500 })
    }

    const conversations = (convRows ?? []) as { ad_source_id: string; contact_id: string }[]
    if (conversations.length === 0) {
      return NextResponse.json({ adsApiConnected: false, note: ADS_NOT_CONNECTED_NOTE, rows: [] })
    }

    const contactIds = [...new Set(conversations.map((c) => c.contact_id))]
    const { data: orderRows, error: orderError } = await supabase
      .from('orders')
      .select('contact_id, total_rs, status')
      .eq('account_id', accountId)
      .in('contact_id', contactIds)
      .limit(ORDER_SCAN_LIMIT)
    const orders =
      orderError || !orderRows
        ? []
        : (orderRows as { contact_id: string; total_rs: number | string | null; status?: string | null }[])

    return NextResponse.json({
      adsApiConnected: false,
      note: ADS_NOT_CONNECTED_NOTE,
      rows: groupAttribution(conversations, orders),
    })
  } catch (error) {
    return toErrorResponse(error)
  }
}
