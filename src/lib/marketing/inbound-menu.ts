/**
 * Self-service inbound menu (Phase 3, features 9–11) — called from the
 * WhatsApp webhook AFTER the orders hook and BEFORE flow dispatch.
 * A consumed message skips flows, automations and AI exactly like a
 * flow-consumed one.
 *
 * What it handles, in order:
 *   1. mkt_menu_* / mkt_faq_* interactive taps (our own buttons/list).
 *   2. The text "menu" (case-insensitive, trimmed) → the option list.
 *   3. FAQ keywords (payment / jazzcash / easypaisa / delivery /
 *      refund) → the 3-button FAQ picker.
 *   4. Catalog search LAST, and only on a confident match
 *      (`matchServices` threshold) — greetings and normal chat must
 *      fall through to the AI untouched.
 *
 * Skipped (consumed: false, no send): the contact's first-ever
 * inbound (the Welcome Flow owns that message), and messages with
 * neither text nor an interactive reply. Spam-blocked contacts never
 * reach here — the caller handles that.
 *
 * Prices are NEVER invented: every price comes from `getStorePrices`
 * (verified store list, baked-in fallback when the store is down).
 * Payment numbers come from `payment_settings`; delivery/refund
 * answers come from `ai_faq_entries` (matched on the question text —
 * that table has no trigger column) and fall back to a neutral
 * pointer to support, never an invented delivery time or refund rule.
 */
import {
  getStorePrices,
  PRICING_PAGE_URL,
  type StorePriceEntry,
} from '../store-prices'
import {
  sendInteractiveButtons,
  sendInteractiveList,
  sendTextMessage,
} from '../whatsapp/meta-api'
import { matchServices } from './catalog-search'

/** The only DB access the handler needs — small on purpose so tests
 *  can inject a fake without touching Supabase. */
export interface LatestOrderRow {
  id: string
  service_name: string
  total_rs: number
  status: string
  created_at: string
}

export interface PaymentSettingsRow {
  jazzcash_number: string | null
  easypaisa_number: string | null
  jazzcash_link: string | null
  easypaisa_link: string | null
}

export interface MarketingMenuStore {
  /** Latest order for the contact (created_at desc, limit 1). */
  findLatestOrder(contactId: string): Promise<LatestOrderRow | null>
  /** The account's payment_settings row, or null when never saved. */
  getPaymentSettings(accountId: string): Promise<PaymentSettingsRow | null>
  /**
   * Active ai_faq_entries answer whose question mentions `keyword`
   * ("delivery" / "refund"), newest first — or null when the owner
   * never wrote one. Never invents an answer.
   */
  findFaqAnswer(accountId: string, keyword: string): Promise<string | null>
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createSupabaseMarketingMenuStore(admin: any): MarketingMenuStore {
  return {
    async findLatestOrder(contactId: string) {
      const { data, error } = await admin
        .from('orders')
        .select('id, service_name, total_rs, status, created_at')
        .eq('contact_id', contactId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (error || !data) return null
      return data as LatestOrderRow
    },
    async getPaymentSettings(accountId: string) {
      const { data, error } = await admin
        .from('payment_settings')
        .select('jazzcash_number, easypaisa_number, jazzcash_link, easypaisa_link')
        .eq('account_id', accountId)
        .maybeSingle()
      if (error || !data) return null
      return data as PaymentSettingsRow
    },
    async findFaqAnswer(accountId: string, keyword: string) {
      const { data, error } = await admin
        .from('ai_faq_entries')
        .select('answer')
        .eq('account_id', accountId)
        .eq('is_active', true)
        .ilike('question', `%${keyword}%`)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (error || !data?.answer) return null
      return data.answer as string
    },
  }
}

export type MenuSendText = (text: string) => Promise<unknown>
export type MenuSendButtons = (args: {
  bodyText: string
  buttons: { id: string; title: string }[]
}) => Promise<unknown>
export type MenuSendList = (args: {
  bodyText: string
  buttonLabel: string
  sections: {
    title?: string
    rows: { id: string; title: string; description?: string }[]
  }[]
}) => Promise<unknown>

export interface MarketingMenuDeps {
  db: MarketingMenuStore
  accountId: string
  conversationId: string
  /** Contact record (only `id` is read — the latest-order lookup). */
  contact: { id: string }
  /** Meta send target: digits-only phone, or a BSUID. */
  to: string
  phoneNumberId: string
  accessToken: string
  /** Inbound text body, or null for non-text / interactive messages. */
  text: string | null
  /** Tapped button/list-row id, or null. */
  interactiveReplyId: string | null
  /** First-ever inbound for this contact — the Welcome Flow owns it. */
  isFirstInbound: boolean
  /** Injectable for tests; default to the real Meta senders. */
  sendText?: MenuSendText
  sendButtons?: MenuSendButtons
  sendList?: MenuSendList
  /** Injectable for tests; defaults to the verified store list. */
  getPrices?: () => Promise<StorePriceEntry[]>
}

export const MENU_IDS = {
  prices: 'mkt_menu_prices',
  status: 'mkt_menu_status',
  support: 'mkt_menu_support',
  faq: 'mkt_menu_faq',
} as const

export const FAQ_IDS = {
  payment: 'mkt_faq_payment',
  delivery: 'mkt_faq_delivery',
  refund: 'mkt_faq_refund',
} as const

/** Fallback whenever the owner never wrote the answer — points at
 *  support instead of inventing a delivery time or refund rule. */
export const NEUTRAL_FAQ_POINTER =
  'Is bare mein hamari support team se poochhein — apna sawal likh dein.'

const FAQ_KEYWORD_RE =
  /\b(payments?|jazzcash|easypaisa|deliver(y|ed)?|refunds?)\b/i

/**
 * "payment kar di hai" / "payment bhej di" / "screenshot bhej di" —
 * the customer is CONFIRMING a payment, not asking about payment
 * methods. The FAQ picker would consume the message and stand the AI
 * down, so the confirmation would never get an acknowledgement.
 * Skip the keyword trigger for these; the AI (or the payment-proof
 * flow) answers instead.
 */
const PAYMENT_CONFIRMATION_RE =
  /\b(payment|paid|paisa|paisay|screenshot|amount)\b[\s\S]{0,40}\b(kar di(ya|a)?|bhej di(ya|a)?|de di(ya|a)?|done|ho ?ga(y|ya|i)|sent|paid)\b/i

/** Exported for the AI proof-sending path (`../ai/proof-sending.ts`):
 * a proof request must never match a payment confirmation — the two
 * are different intents and the confirmation belongs to the payment
 * flow, not to proof sending. */
export { PAYMENT_CONFIRMATION_RE }

const ORDER_STATUS_LABELS: Record<string, string> = {
  order_placed: 'Order placed',
  payment_done: 'Payment done',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
}

function formatPricesLine(entry: StorePriceEntry): string {
  return `• ${entry.name} — Rs ${entry.prices.join(' / Rs ')}`
}

function formatPaymentAnswer(settings: PaymentSettingsRow | null): string {
  if (!settings) return NEUTRAL_FAQ_POINTER
  const lines = ['Payment karne ke liye ye methods available hain:']
  if (settings.jazzcash_number) lines.push(`JazzCash: ${settings.jazzcash_number}`)
  if (settings.jazzcash_link) lines.push(`JazzCash link: ${settings.jazzcash_link}`)
  if (settings.easypaisa_number) lines.push(`Easypaisa: ${settings.easypaisa_number}`)
  if (settings.easypaisa_link) lines.push(`Easypaisa link: ${settings.easypaisa_link}`)
  if (lines.length === 1) return NEUTRAL_FAQ_POINTER
  lines.push('Payment ke baad screenshot yahan bhej dein.')
  return lines.join('\n')
}

async function sendFaqButtons(sendButtons: MenuSendButtons): Promise<void> {
  await sendButtons({
    bodyText:
      'Kis bare mein maloom karna hai? Neeche diye gaye option par tap karein:',
    buttons: [
      { id: FAQ_IDS.payment, title: 'Payment method' },
      { id: FAQ_IDS.delivery, title: 'Delivery time' },
      { id: FAQ_IDS.refund, title: 'Refund policy' },
    ],
  })
}

export async function handleMarketingMenu(
  deps: MarketingMenuDeps,
): Promise<{ consumed: boolean }> {
  const {
    db,
    accountId,
    contact,
    to,
    phoneNumberId,
    accessToken,
    text,
    interactiveReplyId,
    isFirstInbound,
  } = deps

  // The Welcome Flow owns the first message (welcome image + voice
  // note + menu) — never answer over it.
  if (isFirstInbound) return { consumed: false }

  const trimmed = (text ?? '').trim()
  if (!interactiveReplyId && !trimmed) return { consumed: false }

  const sendText: MenuSendText =
    deps.sendText ??
    ((body) =>
      sendTextMessage({ phoneNumberId, accessToken, to, text: body }))
  const sendButtons: MenuSendButtons =
    deps.sendButtons ??
    ((args) =>
      sendInteractiveButtons({
        phoneNumberId,
        accessToken,
        to,
        bodyText: args.bodyText,
        buttons: args.buttons,
      }))
  const sendList: MenuSendList =
    deps.sendList ??
    ((args) =>
      // List messages support TEXT headers only — never pass an image
      // header here (Meta rejects it with #131009).
      sendInteractiveList({
        phoneNumberId,
        accessToken,
        to,
        bodyText: args.bodyText,
        buttonLabel: args.buttonLabel,
        sections: args.sections,
      }))
  const getPrices = deps.getPrices ?? getStorePrices

  // --- 1. Interactive taps on our own buttons / list rows --------
  if (interactiveReplyId) {
    switch (interactiveReplyId) {
      case MENU_IDS.prices: {
        const prices = await getPrices()
        const top = prices.slice(0, 8)
        await sendText(
          'Hamari services aur prices (Rs):\n' +
            top.map(formatPricesLine).join('\n') +
            `\n\nPoori price list: ${PRICING_PAGE_URL}`,
        )
        return { consumed: true }
      }
      case MENU_IDS.status: {
        const order = await db.findLatestOrder(contact.id)
        if (!order) {
          await sendText(
            'Aap ka koi open order nahi hai. Order karne ke liye service ka naam likhein, masalan "TikTok 1000 Likes".',
          )
        } else {
          const statusLabel =
            ORDER_STATUS_LABELS[order.status] ?? order.status
          await sendText(
            'Aap ka latest order:\n' +
              `Service: ${order.service_name}\n` +
              `Total: Rs ${order.total_rs}\n` +
              `Status: ${statusLabel}\n` +
              `Date: ${new Date(order.created_at).toLocaleDateString('en-GB')}`,
          )
        }
        return { consumed: true }
      }
      case MENU_IDS.support: {
        // Consumed for THIS message only — no state is set; the
        // customer just types their question next and the AI (or an
        // agent) picks it up.
        await sendText(
          'Zaroor! Apna sawal yahan likh dein, hamari support team jald jawab degi.',
        )
        return { consumed: true }
      }
      case MENU_IDS.faq: {
        await sendFaqButtons(sendButtons)
        return { consumed: true }
      }
      case FAQ_IDS.payment: {
        const settings = await db.getPaymentSettings(accountId)
        await sendText(formatPaymentAnswer(settings))
        return { consumed: true }
      }
      case FAQ_IDS.delivery: {
        const answer = await db.findFaqAnswer(accountId, 'delivery')
        await sendText(answer ?? NEUTRAL_FAQ_POINTER)
        return { consumed: true }
      }
      case FAQ_IDS.refund: {
        const answer = await db.findFaqAnswer(accountId, 'refund')
        await sendText(answer ?? NEUTRAL_FAQ_POINTER)
        return { consumed: true }
      }
      default:
        // Not one of ours (a Flow button, a template quick-reply) —
        // fall through to flows / AI untouched.
        return { consumed: false }
    }
  }

  // --- 2. "menu" text --------------------------------------------
  if (/^menu[.!?]?$/.test(trimmed.toLowerCase())) {
    await sendList({
      bodyText:
        'Assalam-o-Alaikum! AH Vision Store mein khush amdeed. Neeche se koi option choose karein:',
      buttonLabel: 'Choose an option',
      sections: [
        {
          title: 'Services',
          rows: [
            {
              id: MENU_IDS.prices,
              title: 'Prices',
              description: 'Services aur prices dekhein',
            },
            {
              id: MENU_IDS.status,
              title: 'My order status',
              description: 'Apne order ka status dekhein',
            },
          ],
        },
        {
          title: 'Help',
          rows: [
            {
              id: MENU_IDS.support,
              title: 'Support',
              description: 'Support team se baat karein',
            },
            {
              id: MENU_IDS.faq,
              title: 'FAQs',
              description: 'Aam sawalat ke jawab',
            },
          ],
        },
      ],
    })
    return { consumed: true }
  }

  // --- 3. FAQ keywords -------------------------------------------
  // ...unless the message is a payment confirmation (see
  // PAYMENT_CONFIRMATION_RE above) — that belongs to the AI /
  // payment-proof flow, not the FAQ picker.
  if (!PAYMENT_CONFIRMATION_RE.test(trimmed) && FAQ_KEYWORD_RE.test(trimmed)) {
    await sendFaqButtons(sendButtons)
    return { consumed: true }
  }

  // --- 4. Catalog search, LAST and only on a confident match -----
  // A confident match needs ≥2 shared tokens and ≥half the service
  // name's tokens hit (see catalog-search.ts) — greetings, "ok",
  // "price kya hai" with no service, and single-word mentions all
  // fall through to the AI.
  if (trimmed.length >= 3) {
    const prices = await getPrices()
    const matches = matchServices(trimmed, prices)
    if (matches.length > 0) {
      await sendText(
        'Ye rahi aap ki service:\n' +
          matches.map((m) => formatPricesLine(m.entry)).join('\n') +
          "\n\nOrder karne ke liye 'order' likhein.",
      )
      return { consumed: true }
    }
  }

  return { consumed: false }
}
