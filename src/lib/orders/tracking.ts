/**
 * Order tracking (Phase 2, feature 6).
 *
 * Pure helpers for answering "where is my order?" — matching the
 * question in English / Roman Urdu / Urdu script, rendering a
 * plain-language status reply from real order rows, and loading the
 * contact's open orders for the AI auto-reply prompt.
 *
 * Nothing here sends a message or invents a status: every label and
 * amount comes from the order row passed in.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  getT,
  type Translate,
  type TranslateValues,
} from '@/lib/i18n/translate'
import { isMissingColumnError } from '@/lib/sales/db'
import { formatOrderTotal } from './format'
import type { OrderStatus } from './types'

const NAMESPACE = 'Orders.tracking'
const t = getT(NAMESPACE)

/**
 * Translate with a bundled-English fallback: next-intl returns the
 * "Namespace.key" path when a message is missing, and the Phase 2
 * keys do not land in messages/*.json until the i18n pass merges
 * .phase2-i18n/worker-b.json — until then the English fallback is
 * what the customer actually sees, never the raw key. Shared by
 * receipts.ts and refunds.ts so the fallback rule lives in one place.
 */
export function translateWithFallback(
  translator: Translate,
  namespace: string,
  key: string,
  fallback: string,
  values?: TranslateValues
): string {
  const out = translator(key, values)
  if (out !== `${namespace}.${key}`) return out
  let rendered = fallback
  for (const [name, value] of Object.entries(values ?? {})) {
    rendered = rendered.replaceAll(`{${name}}`, String(value))
  }
  return rendered
}

/** Shorthand for this module's own namespace. */
function tx(key: string, fallback: string, values?: TranslateValues): string {
  return translateWithFallback(t, NAMESPACE, key, fallback, values)
}

/** Amount still owed on an order: total - discount - wallet credit. */
export function orderAmountDue(order: {
  total_rs: number
  discount_rs: number
  wallet_deducted_rs?: number | null
}): number {
  const wallet = order.wallet_deducted_rs ?? 0
  return Math.max(0, order.total_rs - order.discount_rs - wallet)
}

/** Plain-language label for an order status (agent + customer facing). */
export function orderStatusLabel(status: OrderStatus | string): string {
  switch (status) {
    case 'order_placed':
      return tx('status.orderPlaced', 'Order placed — payment pending')
    case 'payment_done':
      return tx('status.paymentDone', 'Payment received — preparing delivery')
    case 'delivered':
      return tx('status.delivered', 'Delivered')
    case 'cancelled':
      return tx('status.cancelled', 'Cancelled')
    default:
      return String(status)
  }
}

// ------------------------------------------------------------
// Matching "where is my order?"
// ------------------------------------------------------------

/** Words that turn a mention of an order into a status question. */
const STATUS_WORDS =
  /\b(kahan|status|track|tracking|kab|hua|milega|ayega|aya|pohanch|deliver|delivery|where|when|arrive|shipped|dispatch|kya\s+hua)\b/

const STATUS_WORDS_URDU = /(کہاں|سٹیٹس|کب|ہوا|ملے|ڈیلیوری|ٹریک|پہنچ)/

/**
 * Direct status-question phrasings — these match on their own,
 * without needing "my order" next to them.
 */
const DIRECT_STATUS_PATTERNS: RegExp[] = [
  /\border\s+(status|track|tracking|kahan|kab)\b/,
  /\border\s+ka\s+kya\s+hua\b/,
  /\border\s+kab\s+(milega|ayega|hoga)\b/,
  /\btrack\s+(my\s+)?order\b/,
  /\border\s+track\b/,
  /\bwhere\s+is\s+my\s+order\b/,
  /\bwhen\s+will\s+my\s+order\s+(arrive|come|be\s+delivered)\b/,
  /\bdelivery\s+kab\b/,
  /\bdeliver\s+kab\b/,
  /آرڈر\s*کہاں/,
  /آرڈر\s*(کا\s*کیا\s*ہوا|سٹیٹس|کب\s*ملے\s*گا|ٹریک)/,
  /ڈیلیوری\s*کب/,
  /میرا\s*آرڈر\s*کہاں/,
]

/** "My / mera order" — needs a status word next to it to count. */
const ORDER_MENTION = /\b(mera\s+order|my\s+order|order\s+mera)\b|میرا\s*آرڈر/

/**
 * True when the message asks for an order's status — English,
 * Roman Urdu, or Urdu script. A bare "mera order" (e.g. "mera order
 * cancel karo") does NOT match: it needs a status-ish word with it.
 */
export function matchesOrderStatusQuestion(text: string): boolean {
  const normalized = (text ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
  if (!normalized) return false
  if (DIRECT_STATUS_PATTERNS.some((re) => re.test(normalized))) return true
  if (!ORDER_MENTION.test(normalized)) return false
  return STATUS_WORDS.test(normalized) || STATUS_WORDS_URDU.test(normalized)
}

// ------------------------------------------------------------
// Reply rendering
// ------------------------------------------------------------

export interface OrderStatusItem {
  id: string
  service_name: string
  quantity?: number | null
  status: OrderStatus | string
  amountDueRs: number
}

/**
 * Render the customer's open orders as a plain status reply.
 * No orders → a polite "no open orders" line. Amounts and labels
 * come from the rows passed in — nothing is invented here.
 */
export function buildOrderStatusReply(
  orders: OrderStatusItem[],
  contactName?: string | null
): string {
  const name = contactName?.trim() ? contactName.trim() : 'there'
  const open = (orders ?? []).filter((o) => o && o.id && o.service_name)
  if (open.length === 0) {
    return tx(
      'noOrders',
      'Hi {name}, you have no open orders with us right now.',
      { name }
    )
  }

  const lines = open.map((o) => {
    const qty = o.quantity && o.quantity > 1 ? ` x${o.quantity}` : ''
    const amountDue = tx('amountDue', 'Amount due: {amount}', {
      amount: formatOrderTotal(o.amountDueRs),
    })
    return (
      `• Order #${o.id.slice(0, 8)} — ${o.service_name}${qty}\n` +
      `  ${orderStatusLabel(o.status)} — ${amountDue}`
    )
  })

  return (
    tx('heading', 'Hi {name}, here is the status of your open order(s):', {
      name,
    }) +
    '\n' +
    lines.join('\n')
  )
}

// ------------------------------------------------------------
// Loading the contact's open orders (for the AI prompt)
// ------------------------------------------------------------

export interface CustomerOrderRow {
  id: string
  service_name: string
  status: OrderStatus
  amountDueRs: number
}

const OPEN_ORDER_COLUMNS_WITH_WALLET =
  'id, service_name, status, total_rs, discount_rs, wallet_deducted_rs, created_at'
const OPEN_ORDER_COLUMNS =
  'id, service_name, status, total_rs, discount_rs, created_at'

async function fetchOpenOrders(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  columns: string
): Promise<Record<string, unknown>[]> {
  const { data, error } = await db
    .from('orders')
    .select(columns)
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .in('status', ['order_placed', 'payment_done'])
    .order('created_at', { ascending: false })
    .limit(5)
  if (error) throw error
  return (data ?? []) as unknown as Record<string, unknown>[]
}

function toCustomerOrderRow(row: Record<string, unknown>): CustomerOrderRow {
  return {
    id: String(row.id),
    service_name: String(row.service_name),
    status: row.status as OrderStatus,
    amountDueRs: orderAmountDue({
      total_rs: Number(row.total_rs ?? 0),
      discount_rs: Number(row.discount_rs ?? 0),
      wallet_deducted_rs:
        row.wallet_deducted_rs == null ? null : Number(row.wallet_deducted_rs),
    }),
  }
}

/**
 * The contact's open orders (order_placed / payment_done), newest
 * first, max 5 — the real data the AI answers status questions
 * from. Fail-open is the CALLER's job (`.catch(() => [])`); this
 * only tolerates a missing wallet column (migration 075 not
 * applied yet) by re-reading without it and treating wallet as 0.
 * Any other error is re-thrown.
 */
export async function loadCustomerOpenOrders(
  db: SupabaseClient,
  accountId: string,
  contactId: string
): Promise<CustomerOrderRow[]> {
  try {
    const rows = await fetchOpenOrders(
      db,
      accountId,
      contactId,
      OPEN_ORDER_COLUMNS_WITH_WALLET
    )
    return rows.map(toCustomerOrderRow)
  } catch (err) {
    if (!isMissingColumnError(err)) throw err
    const rows = await fetchOpenOrders(
      db,
      accountId,
      contactId,
      OPEN_ORDER_COLUMNS
    )
    return rows.map(toCustomerOrderRow)
  }
}

// ------------------------------------------------------------
// Loading the contact's past (delivered) orders — deal memory
// ------------------------------------------------------------

/** One completed deal, for the AI's deal memory (Part 5). */
export interface PastOrderRow {
  id: string
  service_name: string
  quantity: number
  total_rs: number
  /**
   * When the deal completed. The orders table has no delivered_at
   * column, so this is updated_at (stamped when the status moved
   * to delivered) — a delivery-date proxy, never invented.
   */
  deliveredAt: string | null
}

const PAST_ORDER_COLUMNS =
  'id, service_name, quantity, total_rs, updated_at'

/**
 * The contact's delivered orders, newest first, max 5 — the deal
 * memory the AI uses to recognise a returning customer ("aapne
 * pehle humse ye deal li thi") instead of treating them as a
 * stranger. Fail-open to [] on ANY error (missing table, failed
 * lookup): a failed deal-memory lookup must never cost the
 * customer their reply.
 */
export async function loadCustomerPastOrders(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  limit = 5
): Promise<PastOrderRow[]> {
  try {
    const { data, error } = await db
      .from('orders')
      .select(PAST_ORDER_COLUMNS)
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .eq('status', 'delivered')
      .order('updated_at', { ascending: false })
      .limit(limit)
    if (error) return []
    return ((data ?? []) as unknown as Record<string, unknown>[]).map(
      (row) => ({
        id: String(row.id),
        service_name: String(row.service_name),
        quantity: Number(row.quantity ?? 1),
        total_rs: Number(row.total_rs ?? 0),
        deliveredAt:
          row.updated_at == null ? null : String(row.updated_at),
      })
    )
  } catch {
    return []
  }
}
