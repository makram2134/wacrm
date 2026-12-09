/**
 * Manual-order create form (Feature 9) — pure helpers for the
 * "Add manual order" dialog on /smm-manual-orders.
 *
 * The dialog reuses the inbox's own loading patterns (client
 * Supabase, CONVERSATION_SELECT for chats, `.from("messages")`
 * for a thread) and only shapes the data here so the dialog stays
 * thin and the logic stays unit-testable:
 *
 * - collectLinksFromMessages: pull the service links out of a
 *   conversation's recent messages, newest first, deduped.
 * - isValidServiceLinkUrl / canSaveManualOrder: client-side gate
 *   for the Save button (the POST API re-validates everything).
 * - buildManualOrderPayload: the exact POST body — panel_order_id
 *   is sent only when the owner typed one.
 */

import { classifyServiceLink, extractUrls } from './link-detection';

export interface ManualOrderMessageLike {
  content_text?: string | null;
}

/**
 * Collect the unique service links from a conversation's messages,
 * in first-seen order (callers pass newest-first, so the most
 * recent link comes first). Payment links are skipped — they are
 * never service links (see link-detection.ts) and the API would
 * reject them with a 400.
 */
export function collectLinksFromMessages(
  messages: readonly ManualOrderMessageLike[]
): string[] {
  const seen = new Set<string>();
  const links: string[] = [];
  for (const message of messages) {
    for (const url of extractUrls(message.content_text ?? '')) {
      if (classifyServiceLink(url) === null) continue;
      if (seen.has(url)) continue;
      seen.add(url);
      links.push(url);
    }
  }
  return links;
}

/** True for a non-empty http(s) URL. */
export function isValidServiceLinkUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Save is enabled only once a chat AND a valid link are chosen. */
export function canSaveManualOrder(
  conversationId: string | null,
  serviceLink: string
): boolean {
  return Boolean(conversationId) && isValidServiceLinkUrl(serviceLink);
}

export interface ManualOrderCreatePayload {
  conversation_id: string;
  service_link: string;
  panel_order_id?: string;
}

/**
 * Build the POST /api/smm/manual-orders body. panel_order_id is
 * omitted entirely when empty — the API then creates the entry as
 * `awaiting_order_id` instead of `placed`.
 */
export function buildManualOrderPayload(
  conversationId: string,
  serviceLink: string,
  panelOrderId?: string
): ManualOrderCreatePayload {
  const payload: ManualOrderCreatePayload = {
    conversation_id: conversationId,
    service_link: serviceLink.trim(),
  };
  const orderId = panelOrderId?.trim();
  if (orderId) payload.panel_order_id = orderId;
  return payload;
}
