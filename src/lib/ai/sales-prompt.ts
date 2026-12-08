/**
 * Sales prompt section for the AI reply assistant (Phase 1 — AI Sales
 * Engine).
 *
 * Pure function: builds the optional sales section that `buildSystemPrompt`
 * appends AFTER the verified price list and BEFORE the business context.
 * It only ever repeats prices passed in by the caller (bundles / combos
 * loaded from the account's own sales data) — it never invents a price,
 * service, order number or delivery promise.
 */

import { orderStatusLabel } from '@/lib/orders/tracking'

export interface SalesPromptSettings {
  /** Max discount the bot may offer while bargaining (percent off). */
  negotiationMaxDiscountPct?: number | null
  /** Discount for returning / loyal customers (percent off). */
  loyaltyDiscountPct?: number | null
  /** Discount when the customer was referred (percent off). */
  referralDiscountPct?: number | null
}

export interface SalesBundle {
  name: string
  priceRs: number
  itemsSummary: string
}

export interface SalesObjection {
  trigger: string
  reply: string
}

export interface SalesFaq {
  question: string
  answer: string
}

export interface SalesCombo {
  serviceName: string
  related: { name: string; priceRs: number }[]
}

export interface CustomerOrder {
  id: string
  service_name: string
  status: string
  amountDueRs: number
}

export interface SalesPromptArgs {
  settings?: SalesPromptSettings | null
  bundles?: SalesBundle[]
  objections?: SalesObjection[]
  faqs?: SalesFaq[]
  combos?: SalesCombo[]
  /**
   * The customer in this chat's open orders (verified rows — see
   * loadCustomerOpenOrders). Rendered as a short block so the model
   * answers order-status questions from real data, never invented
   * orders, statuses or amounts. Optional; omitted when empty.
   */
  customerOrders?: CustomerOrder[]
  /**
   * SMM manual-order workflow (Feature 9): the customer in this
   * chat has a payment-confirmed order (`payment_done`). Tell the
   * model to ask for the service link, which the owner needs before
   * the order can be placed on the SMM panel. Only set when a
   * payment is actually confirmed — never otherwise.
   */
  collectServiceLink?: boolean
}

function cleanPct(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const clamped = Math.max(0, Math.min(100, Math.floor(value)))
  return clamped
}

/**
 * Build the sales section of the system prompt. Returns '' when there
 * is nothing to teach (no settings, bundles, objections, FAQs or
 * combos) so callers can skip it entirely.
 */
export function buildSalesPromptSection(args: SalesPromptArgs): string {
  const settings = args.settings ?? null
  const bundles = (args.bundles ?? []).filter((b) => b.name?.trim())
  const objections = (args.objections ?? []).filter(
    (o) => o.trigger?.trim() && o.reply?.trim(),
  )
  const faqs = (args.faqs ?? []).filter((f) => f.question?.trim() && f.answer?.trim())
  const combos = (args.combos ?? []).filter(
    (c) => c.serviceName?.trim() && (c.related ?? []).length > 0,
  )
  const customerOrders = (args.customerOrders ?? []).filter(
    (o) => o.id?.trim() && o.service_name?.trim(),
  )
  const collectServiceLink = args.collectServiceLink === true

  const negotiationMax = cleanPct(settings?.negotiationMaxDiscountPct)
  const loyalty = cleanPct(settings?.loyaltyDiscountPct)
  const referral = cleanPct(settings?.referralDiscountPct)

  const hasAnything =
    negotiationMax !== null ||
    loyalty !== null ||
    referral !== null ||
    bundles.length > 0 ||
    objections.length > 0 ||
    faqs.length > 0 ||
    combos.length > 0 ||
    customerOrders.length > 0 ||
    collectServiceLink
  if (!hasAnything) return ''

  const lines: string[] = [
    'Sales guidance — you are also the shop\'s sales agent. Follow this flow: ' +
      'ask which service the customer wants, confirm the quantity, quote the price ONLY from the verified price list above, ' +
      'collect the payment details (JazzCash / Easypaisa), and confirm the order with the customer before placing it. ' +
      'Never invent a price, a service, an order number, or a delivery promise — if it is not in the verified price list, say so and point to the pricing page.',
  ]

  if (negotiationMax !== null || loyalty !== null || referral !== null) {
    const parts: string[] = []
    if (negotiationMax !== null) {
      parts.push(
        `the customer may bargain — you may offer a discount of up to ${negotiationMax}% off and NEVER more than that; ` +
          `if they push for a bigger discount, do not agree — reply with exactly [[HANDOFF]] so a human takes over`,
      )
    }
    if (loyalty !== null) {
      parts.push(`returning customers may be offered ${loyalty}% off`)
    }
    if (referral !== null) {
      parts.push(`customers referred by someone else may be offered ${referral}% off`)
    }
    lines.push(`Discounts: ${parts.join('; ')}.`)
  }

  if (bundles.length > 0) {
    lines.push(
      'Bundles (verified prices — quote these exactly):\n' +
        bundles
          .map(
            (b) =>
              `- ${b.name.trim()} — Rs ${b.priceRs}${b.itemsSummary?.trim() ? ` (${b.itemsSummary.trim()})` : ''}`,
          )
          .join('\n'),
    )
  }

  if (objections.length > 0) {
    lines.push(
      'Common objections — when the customer raises one of these, answer along these lines:\n' +
        objections
          .map((o) => `- If they say "${o.trigger.trim()}": ${o.reply.trim()}`)
          .join('\n'),
    )
  }

  if (faqs.length > 0) {
    lines.push(
      'Frequently asked questions — use these answers for these questions:\n' +
        faqs.map((f) => `- Q: ${f.question.trim()}\n  A: ${f.answer.trim()}`).join('\n'),
    )
  }

  if (combos.length > 0) {
    lines.push(
      'Combos — after the customer picks a service, suggest ONE related service as a combo, with its verified combined price:\n' +
        combos
          .map((c) => {
            const related = c.related
              .map((r) => `${r.name} — Rs ${r.priceRs}`)
              .join('; ')
            return `- After ${c.serviceName.trim()}, suggest: ${related}`
          })
          .join('\n'),
    )
  }

  if (customerOrders.length > 0) {
    lines.push(
      "CUSTOMER'S ORDERS — the customer in this chat has these open orders (verified data — use them to answer order-status questions; never invent an order, a status, or an amount):\n" +
        customerOrders
          .map(
            (o) =>
              `- Order #${o.id.slice(0, 8)} — ${o.service_name.trim()} — ${orderStatusLabel(o.status)} — Amount due: Rs ${o.amountDueRs}`,
          )
          .join('\n'),
    )
  }

  if (collectServiceLink) {
    lines.push(
      'SERVICE LINK — this customer has a payment-confirmed order. Ask them to send the link to the post or video they want the service on (their TikTok video link, YouTube video link, Instagram post/reel link, or Facebook post link). The link is needed before the order can be placed — do not promise a delivery time, and never invent a link or an order number.',
    )
  }

  return lines.join('\n\n')
}
