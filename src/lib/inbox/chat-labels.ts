import type { Conversation } from '@/types';
import { isOpenOrderStatus, isOrderStatus } from '@/lib/orders/types';

/**
 * Chat labels (2026-12-10, user order) — auto-assigned badges shown
 * on each chat-list row, OUTSIDE the chat, derived from live
 * order / deal / chat state. NOT the contact-tag taxonomy in
 * src/lib/labels.ts (service-interest labels stored as tags):
 * these four are a display-only derivation — nothing is written
 * to the DB, so they can never go stale; the list refetches the
 * batch endpoint and re-derives on every load / resync.
 *
 * Priority (one label per chat, first match wins):
 *   VERIFIED    — a deal is completed (delivered order, or a won
 *                 deal). Shown big and prominent: a completed deal
 *                 is the fact the owner scans the list for.
 *   PROCESSING  — a deal is in progress (an open order, or an open
 *                 deal) and nothing is completed yet.
 *   PENDING     — awaiting something: the customer is waiting for
 *                 our reply, or an order needs owner review
 *                 (payment screenshot could not be verified).
 *   NEW CUSTOMER — no orders and no deals at all, and the contact
 *                 (or, failing that, the conversation) started in
 *                 the last 7 days.
 *   null        — none of the above (e.g. an old contact who never
 *                 ordered and is not waiting on a reply).
 */

export const CHAT_LABELS = [
  'verified',
  'processing',
  'pending',
  'new_customer',
] as const;

export type ChatLabel = (typeof CHAT_LABELS)[number];

/** Display text for the list badge — always full words, never an icon alone. */
export const CHAT_LABEL_TEXT: Record<ChatLabel, string> = {
  verified: 'VERIFIED',
  processing: 'PROCESSING',
  pending: 'PENDING',
  new_customer: 'NEW CUSTOMER',
};

/**
 * Badge classes, shared by the list row and the contact sidebar.
 * VERIFIED is deliberately the biggest and loudest: white on
 * solid green — a completed deal is the fact the owner scans for.
 */
export const CHAT_LABEL_BADGE_CLASS: Record<ChatLabel, string> = {
  verified: 'bg-[#128C4B] px-2 py-0.5 text-[11px] font-extrabold text-white',
  processing: 'bg-blue-600/10 text-blue-700 dark:text-blue-400',
  pending: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  new_customer: 'bg-violet-600/10 text-violet-700 dark:text-violet-400',
};

/** A contact counts as new for this long after first contact. */
export const NEW_CUSTOMER_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Minimal order state the derivation needs (status + review flag). */
export interface ChatLabelOrderState {
  status: string;
  needs_review?: boolean | null;
}

/** Minimal deal state the derivation needs. */
export interface ChatLabelDealState {
  status?: string | null;
}

export interface ChatLabelInput {
  conversation: Pick<
    Conversation,
    'status' | 'created_at' | 'last_inbound_at' | 'last_reply_at'
  > & { contact?: { created_at: string } | null };
  orders: ChatLabelOrderState[];
  deals: ChatLabelDealState[];
  /** Defaults to Date.now() — injectable for tests. */
  now?: number;
}

function hasDeliveredOrder(orders: ChatLabelOrderState[]): boolean {
  return orders.some((o) => o.status === 'delivered');
}

function hasWonDeal(deals: ChatLabelDealState[]): boolean {
  return deals.some(
    (d) =>
      typeof d.status === 'string' &&
      ['won', 'completed', 'delivered'].includes(d.status.toLowerCase())
  );
}

function hasOpenOrder(orders: ChatLabelOrderState[]): boolean {
  return orders.some(
    (o) => isOrderStatus(o.status) && isOpenOrderStatus(o.status)
  );
}

function hasOpenDeal(deals: ChatLabelDealState[]): boolean {
  return deals.some(
    (d) => typeof d.status === 'string' && d.status.toLowerCase() === 'open'
  );
}

/**
 * True when the customer is waiting for our reply: their latest
 * inbound is newer than our latest reply (or we never replied).
 * A closed chat is never awaiting — same rule as
 * `isAwaitingReply` in ./inbox-filters.
 */
export function isChatAwaitingReply(
  conversation: Pick<
    Conversation,
    'status' | 'last_inbound_at' | 'last_reply_at'
  >
): boolean {
  if (conversation.status === 'closed' || !conversation.last_inbound_at)
    return false;
  if (!conversation.last_reply_at) return true;
  return (
    new Date(conversation.last_reply_at).getTime() <
    new Date(conversation.last_inbound_at).getTime()
  );
}

export function deriveChatLabel(input: ChatLabelInput): ChatLabel | null {
  const { conversation, orders, deals } = input;
  const now = input.now ?? Date.now();

  // VERIFIED — a completed deal outranks everything: even a chat
  // with a second order still in progress reads as a proven buyer.
  if (hasDeliveredOrder(orders) || hasWonDeal(deals)) return 'verified';

  // PROCESSING — a deal in progress.
  if (hasOpenOrder(orders) || hasOpenDeal(deals)) return 'processing';

  // PENDING — awaiting something: our reply, or an owner review of
  // an unverifiable payment screenshot.
  if (orders.some((o) => o.needs_review) || isChatAwaitingReply(conversation))
    return 'pending';

  // NEW CUSTOMER — no orders, no deals, recently arrived.
  if (orders.length === 0 && deals.length === 0) {
    const since = conversation.contact?.created_at ?? conversation.created_at;
    if (since && now - new Date(since).getTime() <= NEW_CUSTOMER_WINDOW_MS)
      return 'new_customer';
  }

  return null;
}
