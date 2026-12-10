/**
 * Website-order reply text (WEBSITE ORDER AI CATCH AND REPLY).
 *
 * Pure module: builds the deterministic, TEXT-ONLY confirmation the
 * AI sends for a parsed website order (`parseWebsiteOrder` output).
 * The model is never consulted for this reply, so the confirmation
 * can never drift into a generic "kya chahiye?" re-ask, and the
 * total is echoed exactly as parsed — never recomputed.
 *
 * Payment details reuse the exact lines the marketing FAQ sends
 * (`../marketing/inbound-menu.ts`, `formatPaymentAnswer`):
 *   JazzCash: <number>
 *   JazzCash link: <link>
 *   Easypaisa: <number>
 *   Easypaisa link: <link>
 * read from `payment_settings` via `loadPaymentSettings` — never
 * hardcoded, never invented. When nothing is configured there is
 * no payment block at all: the reply says the team will send the
 * details, instead of a blank block or a made-up number.
 *
 * No website link: this is an order confirmation, not a browsing
 * question (see WEBSITE_LINK_INSTRUCTION — never attach the link
 * to confirmations or payment details).
 */

import type { WebsiteOrder } from './website-order';
import type { PaymentSettings } from '@/lib/payments/settings';

/** Sent in place of the payment block when no details are configured. */
export const WEBSITE_ORDER_PAYMENT_PENDING_LINE =
  'Payment details hamari team aapko jald bhej degi.';

/**
 * The payment-details lines for the reply, in the marketing FAQ's
 * exact shape. Null when no number/link is configured — the caller
 * then uses WEBSITE_ORDER_PAYMENT_PENDING_LINE instead.
 */
export function formatWebsiteOrderPaymentDetails(
  settings: PaymentSettings | null
): string | null {
  if (!settings) return null;
  const lines: string[] = [];
  if (settings.jazzcash_number)
    lines.push(`JazzCash: ${settings.jazzcash_number}`);
  if (settings.jazzcash_link)
    lines.push(`JazzCash link: ${settings.jazzcash_link}`);
  if (settings.easypaisa_number)
    lines.push(`Easypaisa: ${settings.easypaisa_number}`);
  if (settings.easypaisa_link)
    lines.push(`Easypaisa link: ${settings.easypaisa_link}`);
  return lines.length > 0 ? lines.join('\n') : null;
}

/**
 * The full order-confirmation reply. Roman Hinglish, warm, short,
 * TEXT ONLY. Names the service, the quantity exactly as the customer
 * sent it (`rawQuantityLabel`), and the parsed total (formatted the
 * way the store formats it, `toLocaleString('en-US')` — PKR 950
 * stays "950", PKR 2850 renders "2,850", matching the order text).
 * Then the payment details, the ask to pay + send the screenshot,
 * and the ask for the service link — so the order can start.
 */
export function buildWebsiteOrderReply(
  order: WebsiteOrder,
  settings: PaymentSettings | null
): string {
  const total = order.totalRs.toLocaleString('en-US');
  const header =
    `Assalam-o-Alaikum! Aapka order confirm hai — ${order.service}, ` +
    `Quantity: ${order.rawQuantityLabel}, Total: PKR ${total}.`;
  const details = formatWebsiteOrderPaymentDetails(settings);
  const paymentPart = details
    ? `Main aapko payment details bhej rahi hoon:\n${details}`
    : WEBSITE_ORDER_PAYMENT_PENDING_LINE;
  return (
    `${header} ${paymentPart}` +
    (details ? '\n' : ' ') +
    'Payment kar dein aur payment ka screenshot bhej dein, aur apni link bhi de dein taake aapka order start kar dein. Shukriya!'
  );
}
