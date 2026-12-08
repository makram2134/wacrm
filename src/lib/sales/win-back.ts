/**
 * Win-back audience — pure selection.
 *
 * An inactive contact is one whose last activity (latest inbound
 * message, or latest order when there is no inbound message) is
 * older than `days`, who had at least one message or order before,
 * and who is not blocked. Sorted by last activity, most recent
 * first, capped at MAX_WIN_BACK_CONTACTS. No DB, no network — the
 * route feeds it the rows.
 */

export const MAX_WIN_BACK_CONTACTS = 200

export interface WinBackContactInput {
  id: string
  name: string | null
  phone: string
  is_blocked: boolean
}

export interface WinBackOrderInput {
  contact_id: string
  total_rs: number
  created_at: string
}

export interface WinBackAudienceRow {
  contact_id: string
  name: string | null
  phone: string
  /** Last inbound customer message, or null when only orders exist. */
  last_message_at: string | null
  total_orders: number
  total_spent_rs: number
}

export const WIN_BACK_DAY_OPTIONS = [30, 60, 90] as const

/** Normalises the `days` query param: only 30/60/90, default 30. */
export function parseWinBackDays(value: string | null): number {
  const parsed = value === null ? NaN : Number.parseInt(value, 10)
  if (parsed === 30 || parsed === 60 || parsed === 90) return parsed
  return 30
}

export function buildWinBackAudience(args: {
  contacts: WinBackContactInput[]
  /** contact_id -> ISO timestamp of the latest inbound message. */
  lastInboundByContact: Map<string, string>
  /** contact_id -> that contact's orders (any status). */
  ordersByContact: Map<string, WinBackOrderInput[]>
  days: number
  now?: number
  limit?: number
}): WinBackAudienceRow[] {
  const { contacts, lastInboundByContact, ordersByContact, days } = args
  const now = args.now ?? Date.now()
  const limit = args.limit ?? MAX_WIN_BACK_CONTACTS
  const cutoff = now - days * 24 * 60 * 60 * 1000

  const scored: Array<{ row: WinBackAudienceRow; lastActivityMs: number }> = []
  for (const contact of contacts) {
    if (contact.is_blocked) continue
    const lastInbound = lastInboundByContact.get(contact.id)
    const orders = ordersByContact.get(contact.id) ?? []
    // No inbound message and no order: never a customer — not win-back.
    if (!lastInbound && orders.length === 0) continue
    const lastInboundMs = lastInbound ? new Date(lastInbound).getTime() : NaN
    const lastOrderMs = orders.reduce(
      (max, o) => Math.max(max, new Date(o.created_at).getTime()),
      -Infinity,
    )
    // Last activity is whichever is more recent — a recent order
    // means the customer is active even if they stopped messaging.
    const lastActivityMs = Math.max(
      Number.isNaN(lastInboundMs) ? -Infinity : lastInboundMs,
      Number.isNaN(lastOrderMs) ? -Infinity : lastOrderMs,
    )
    if (!Number.isFinite(lastActivityMs) || lastActivityMs >= cutoff) continue
    scored.push({
      row: {
        contact_id: contact.id,
        name: contact.name,
        phone: contact.phone,
        last_message_at: lastInbound ?? null,
        total_orders: orders.length,
        total_spent_rs: orders.reduce((sum, o) => sum + (Number(o.total_rs) || 0), 0),
      },
      lastActivityMs,
    })
  }
  scored.sort((a, b) => b.lastActivityMs - a.lastActivityMs)
  return scored.slice(0, limit).map((s) => s.row)
}
