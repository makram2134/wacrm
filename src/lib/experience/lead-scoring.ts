/**
 * Lead scoring (Phase 4, feature 1) — hot / warm / cold per contact.
 *
 * Pure scoring: `scoreLead` takes reply count, order count and the
 * last activity timestamp and returns a 0–100 score plus a band.
 * No column is stored — the score is computed on read, so it can
 * never go stale.
 *
 * Points (max 100):
 *   replies   — 2 per inbound customer reply, capped at 20 replies (40)
 *   orders    — 8 per order placed, capped at 5 orders (40)
 *   recency   — last activity ≤7d: 20, ≤30d: 12, ≤90d: 5, older/none: 0
 *
 * Bands: hot ≥ 60, warm ≥ 30, otherwise cold.
 *
 * `getLeadScore` is the query helper: it reads the contact's orders,
 * conversations (last_inbound_at, falling back to updated_at exactly
 * like the segment resolver) and inbound message count, and also
 * reports the VIP flag and verified-buyer state so one call feeds
 * the sidebar badges. A missing `orders` table (pre-069) or a
 * missing `messages` table reads as zero — never a 500.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingTableError } from '@/lib/sales/db';
import { chunk, fetchAllPages } from '@/lib/supabase/paged-query';

export type LeadBand = 'hot' | 'warm' | 'cold';

export interface LeadScoreInput {
  /** Inbound customer messages across all the contact's conversations. */
  replyCount: number;
  /** Orders placed (any status). */
  orderCount: number;
  /** Latest inbound activity, ISO string, or null when never active. */
  lastActivityAt: string | null;
  /** Injectable clock for tests; defaults to now. */
  now?: Date;
}

export interface LeadScore {
  score: number;
  band: LeadBand;
  replyCount: number;
  orderCount: number;
  lastActivityAt: string | null;
}

export interface ContactLeadScore extends LeadScore {
  contactId: string;
  isVip: boolean;
  isVerifiedBuyer: boolean;
}

export const LEAD_BAND_MIN_SCORE: Record<LeadBand, number> = {
  hot: 60,
  warm: 30,
  cold: 0,
} as const;

/** Points for recency, most recent first. */
const RECENCY_BUCKETS: { maxDays: number; points: number }[] = [
  { maxDays: 7, points: 20 },
  { maxDays: 30, points: 12 },
  { maxDays: 90, points: 5 },
];

function recencyPoints(lastActivityAt: string | null, now: Date): number {
  if (!lastActivityAt) return 0;
  const last = new Date(lastActivityAt).getTime();
  if (!Number.isFinite(last)) return 0;
  const ageMs = now.getTime() - last;
  // A future timestamp (clock skew) counts as "just now".
  if (ageMs < 0) return RECENCY_BUCKETS[0].points;
  const ageDays = ageMs / (24 * 60 * 60 * 1000);
  for (const bucket of RECENCY_BUCKETS) {
    if (ageDays <= bucket.maxDays) return bucket.points;
  }
  return 0;
}

/**
 * Pure lead score. Negative counts are clamped to 0; the score is
 * always an integer in 0..100.
 */
export function scoreLead(input: LeadScoreInput): LeadScore {
  const replyCount = Math.max(0, Math.floor(input.replyCount));
  const orderCount = Math.max(0, Math.floor(input.orderCount));
  const now = input.now ?? new Date();

  const score =
    Math.min(replyCount, 20) * 2 +
    Math.min(orderCount, 5) * 8 +
    recencyPoints(input.lastActivityAt, now);

  const band: LeadBand =
    score >= LEAD_BAND_MIN_SCORE.hot
      ? 'hot'
      : score >= LEAD_BAND_MIN_SCORE.warm
        ? 'warm'
        : 'cold';

  return {
    score,
    band,
    replyCount,
    orderCount,
    lastActivityAt: input.lastActivityAt,
  };
}

interface OrderRow {
  contact_id: string;
  status: string;
}

interface ConversationRow {
  id: string;
  last_inbound_at: string | null;
  updated_at: string | null;
}

interface MessageRow {
  id: string;
}

async function fetchOrderRows(
  db: SupabaseClient,
  accountId: string,
  contactId: string
): Promise<OrderRow[]> {
  try {
    return await fetchAllPages<OrderRow>((from, to) =>
      db
        .from('orders')
        .select('contact_id, status')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .order('id')
        .range(from, to)
    );
  } catch (err) {
    // No orders table yet (pre-069): no orders, not verified.
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

async function fetchConversations(
  db: SupabaseClient,
  accountId: string,
  contactId: string
): Promise<ConversationRow[]> {
  const rows = await fetchAllPages<ConversationRow>((from, to) =>
    db
      .from('conversations')
      .select('id, last_inbound_at, updated_at')
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .order('id')
      .range(from, to)
  );
  return rows;
}

async function fetchInboundReplyCount(
  db: SupabaseClient,
  conversationIds: string[]
): Promise<number> {
  if (conversationIds.length === 0) return 0;
  let total = 0;
  try {
    for (const ids of chunk(conversationIds)) {
      const rows = await fetchAllPages<MessageRow>((from, to) =>
        db
          .from('messages')
          .select('id')
          .in('conversation_id', ids)
          .eq('sender_type', 'customer')
          .order('id')
          .range(from, to)
      );
      total += rows.length;
    }
  } catch (err) {
    // Messages table missing on a very old database: no replies.
    if (isMissingTableError(err)) return 0;
    throw err;
  }
  return total;
}

/**
 * Full lead score for one contact, from the live tables. Missing
 * orders/messages tables read as zero; a contact with no
 * conversations scores on orders alone (recency 0).
 */
export async function getLeadScore(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  now: Date = new Date()
): Promise<ContactLeadScore> {
  const [orders, conversations, contact] = await Promise.all([
    fetchOrderRows(db, accountId, contactId),
    fetchConversations(db, accountId, contactId),
    db
      .from('contacts')
      .select('id, is_vip')
      .eq('account_id', accountId)
      .eq('id', contactId)
      .maybeSingle(),
  ]);

  // The is_vip column lands with migration 077; on an old database
  // the select errors with 42703 — read as "not VIP", never a 500.
  // (The error is on the awaited result, not a throw.)
  const contactRow = (contact.error ? null : contact.data) as {
    is_vip?: boolean | null;
  } | null;
  const isVip = contactRow?.is_vip === true;

  let lastActivityAt: string | null = null;
  for (const conv of conversations) {
    const candidate = conv.last_inbound_at ?? conv.updated_at;
    if (!candidate) continue;
    if (
      lastActivityAt === null ||
      new Date(candidate).getTime() > new Date(lastActivityAt).getTime()
    ) {
      lastActivityAt = candidate;
    }
  }

  const replyCount = await fetchInboundReplyCount(
    db,
    conversations.map((conv) => conv.id)
  );

  const scored = scoreLead({
    replyCount,
    orderCount: orders.length,
    lastActivityAt,
    now,
  });

  return {
    ...scored,
    contactId,
    isVip,
    isVerifiedBuyer: orders.some((order) => order.status === 'delivered'),
  };
}
