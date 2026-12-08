/**
 * GET /api/sales/price-drops — detect live price drops vs the
 * account's last-seen prices and list the past buyers of each
 * dropped service so the admin can notify them via broadcast.
 *
 * The diff itself lives in src/lib/sales/price-drops.ts (Worker A):
 * `diffPriceDrops(liveEntries, snapshots)` compares the live
 * store list's lowest tier against `price_snapshots` (migration
 * 074). This route reads the snapshots, resolves buyers, then
 * upserts the snapshot to the live prices — so the same drop is
 * never reported twice.
 *
 * Fail-open: a missing price_snapshots table (migration not
 * applied yet) returns `{ drops: [], snapshot_seeded: false }`,
 * never a 500. First run (no snapshot rows) seeds the snapshot
 * and returns `{ drops: [] }` — everything is not a drop on
 * first run.
 */
import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { getStorePrices } from '@/lib/store-prices'
import { diffPriceDrops, type PriceSnapshot } from '@/lib/sales/price-drops'

export interface PriceDropBuyer {
  contact_id: string
  name: string | null
  phone: string
  orders: number
}

export interface PriceDropResult {
  service_name: string
  old_price_rs: number
  new_price_rs: number
  buyers: PriceDropBuyer[]
  /** Buyer contact ids — the suggested broadcast audience. */
  audience_contact_ids: string[]
}

/** Order statuses that make someone a past buyer of a service. */
const BUYER_ORDER_STATUSES = ['delivered', 'payment_done', 'order_placed']

/**
 * Pure grouping: orders + contacts -> per-service buyer lists,
 * most orders first. Orders whose contact is unknown are skipped.
 */
export function groupBuyersByService(
  orders: { contact_id: string; service_name: string }[],
  contacts: { id: string; name: string | null; phone: string }[],
): Map<string, PriceDropBuyer[]> {
  const contactById = new Map(contacts.map((c) => [c.id, c]))
  const counts = new Map<string, Map<string, number>>()
  for (const order of orders) {
    if (!contactById.has(order.contact_id)) continue
    const byContact = counts.get(order.service_name) ?? new Map<string, number>()
    byContact.set(order.contact_id, (byContact.get(order.contact_id) ?? 0) + 1)
    counts.set(order.service_name, byContact)
  }
  const out = new Map<string, PriceDropBuyer[]>()
  for (const [serviceName, byContact] of counts) {
    const buyers: PriceDropBuyer[] = [...byContact.entries()].map(([contactId, orderCount]) => {
      const contact = contactById.get(contactId) as { id: string; name: string | null; phone: string }
      return { contact_id: contactId, name: contact.name, phone: contact.phone, orders: orderCount }
    })
    buyers.sort((a, b) => b.orders - a.orders)
    out.set(serviceName, buyers)
  }
  return out
}

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent')
    const entries = await getStorePrices()

    const { data: snapRows, error: snapError } = await supabase
      .from('price_snapshots')
      .select('service_name, price_rs')
      .eq('account_id', accountId)
    if (snapError || !snapRows) {
      console.warn('[sales price-drops] price_snapshots unavailable:', snapError?.message)
      return NextResponse.json({ drops: [], snapshot_seeded: false })
    }
    const snapshots: PriceSnapshot[] = []
    for (const row of snapRows as { service_name: string; price_rs: number | string }[]) {
      const price = Number(row.price_rs)
      if (typeof row.service_name !== 'string' || !Number.isFinite(price)) continue
      snapshots.push({ service_name: row.service_name, price_rs: price })
    }

    const drops = diffPriceDrops(entries, snapshots)

    let buyersByService = new Map<string, PriceDropBuyer[]>()
    if (drops.length > 0) {
      const serviceNames = drops.map((d) => d.serviceName)
      const { data: orderRows, error: ordersError } = await supabase
        .from('orders')
        .select('contact_id, service_name')
        .eq('account_id', accountId)
        .in('service_name', serviceNames)
        .in('status', BUYER_ORDER_STATUSES)
        .limit(5000)
      if (!ordersError && orderRows && orderRows.length > 0) {
        const rows = orderRows as { contact_id: string; service_name: string }[]
        const contactIds = [...new Set(rows.map((r) => r.contact_id))]
        const { data: contactRows } = await supabase
          .from('contacts')
          .select('id, name, phone')
          .in('id', contactIds)
        buyersByService = groupBuyersByService(
          rows,
          (contactRows ?? []) as { id: string; name: string | null; phone: string }[],
        )
      }
    }

    // Upsert the baseline so this drop is not reported twice. The
    // first run seeds the snapshot (drops is [] then, by design).
    const nowIso = new Date().toISOString()
    const { error: upsertError } = await supabase.from('price_snapshots').upsert(
      entries.map((e) => ({
        account_id: accountId,
        service_name: e.name,
        price_rs: Math.min(...e.prices),
        seen_at: nowIso,
      })),
      { onConflict: 'account_id,service_name' },
    )
    if (upsertError) {
      console.warn('[sales price-drops] snapshot upsert failed:', upsertError.message)
    }

    const results: PriceDropResult[] = drops.map((d) => {
      const buyers = buyersByService.get(d.serviceName) ?? []
      return {
        service_name: d.serviceName,
        old_price_rs: d.oldPriceRs,
        new_price_rs: d.newPriceRs,
        buyers,
        audience_contact_ids: buyers.map((b) => b.contact_id),
      }
    })
    return NextResponse.json({ drops: results, snapshot_seeded: !upsertError })
  } catch (err) {
    return toErrorResponse(err)
  }
}
