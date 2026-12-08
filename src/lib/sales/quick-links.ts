/**
 * Quick order links (Phase 2, feature 15) — pure builders.
 *
 * `orderLinkForService` builds the wa.me link a customer taps to
 * start an order with the business on WhatsApp; `qrImageUrl` turns
 * that link into a QR image.
 *
 * The QR image comes from api.qrserver.com's free QR-code image
 * API (https://goqr.me/api/) — an external image service, no key
 * needed; the URL is just an <img> src, nothing is uploaded.
 */

export interface OrderLinkInput {
  /** Business WhatsApp number in any human form (+92 300 …, 0300-…). */
  businessPhone: string;
  serviceName: string;
  quantity: number;
  unitPriceRs: number;
}

/**
 * wa.me order link for one service at one verified price.
 * The phone is reduced to digits only; the message is
 * `Hi! I want to order <service> x<qty> (Rs <total>). Please confirm.`
 * with the total computed here (quantity x unit price).
 */
export function orderLinkForService(input: OrderLinkInput): string {
  const digits = input.businessPhone.replace(/\D/g, '');
  const total = input.quantity * input.unitPriceRs;
  const message = `Hi! I want to order ${input.serviceName} x${input.quantity} (Rs ${total}). Please confirm.`;
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

/** 200x200 QR image URL for a wa.me link (see header note). */
export function qrImageUrl(waLink: string): string {
  return `https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(waLink)}`;
}
