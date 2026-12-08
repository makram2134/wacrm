/**
 * TV dashboard (Phase 6, Ops, feature 4) — big-screen stats.
 *
 * Today's orders, open chats, revenue and AI-handled count for
 * the account, computed live on load (auto-refresh is the page's
 * interval refetch, not a stored counter).
 *
 * Definitions (all honest, no invented values):
 *
 *   - "Today" is the current calendar day in Asia/Karachi, the
 *     account operating timezone (same boundary as
 *     `startOfTodayKarachi` in src/lib/ai/autoreply-transitions).
 *   - Orders today: rows in `orders` created today, excluding
 *     `status = 'cancelled'` — a cancelled order was placed and
 *     then undone, so it is neither a live order nor revenue.
 *     Revenue is the SUM of the stored `total_rs` column only
 *     (unit_price_rs * quantity, computed server-side from the
 *     verified store price list); nothing is priced here.
 *   - Open chats: conversations whose status is not 'closed'
 *     ('open' or 'pending'), current state.
 *   - AI-handled today: messages with sender_type 'bot' created
 *     today — the AI's replies (auto-replies, flows and
 *     automations all write sender_type 'bot'). It counts AI
 *     messages, not AI-resolved chats; the label on the page
 *     says so.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { startOfTodayKarachi } from '@/lib/ai/autoreply-transitions';
import {
  fetchAllInChunks,
  fetchAllPages,
} from '@/lib/supabase/paged-query';

export interface TvStats {
  /** Today's calendar date in Asia/Karachi. */
  date: { year: number; month: number; day: number };
  windowStart: string;
  /** Non-cancelled orders created today. */
  orders_today: number;
  /** Sum of stored total_rs over those orders, in Rs. */
  revenue_today_rs: number;
  /** Conversations with status <> 'closed' right now. */
  open_chats: number;
  /** Messages with sender_type 'bot' created today. */
  ai_handled_today: number;
}

export interface TvStatsOrderRow {
  total_rs: number;
  status: string;
}

/**
 * Pure: TV stats from today's order rows + the two counts.
 * Cancelled orders contribute nothing to orders or revenue.
 */
export function computeTvStats(input: {
  ordersToday: readonly TvStatsOrderRow[];
  openChats: number;
  aiHandledToday: number;
  date: { year: number; month: number; day: number };
  windowStart: string;
}): TvStats {
  let orders_today = 0;
  let revenue_today_rs = 0;
  for (const order of input.ordersToday) {
    if (order.status === 'cancelled') continue;
    orders_today += 1;
    revenue_today_rs += order.total_rs;
  }
  return {
    date: input.date,
    windowStart: input.windowStart,
    orders_today,
    revenue_today_rs,
    open_chats: input.openChats,
    ai_handled_today: input.aiHandledToday,
  };
}

/** TV stats for the account, for today (Asia/Karachi). */
export async function getTvStats(
  supabase: SupabaseClient,
  accountId: string,
  now: Date = new Date()
): Promise<TvStats> {
  const start = startOfTodayKarachi(now);
  const windowStart = start.toISOString();

  const ordersToday = await fetchAllPages<TvStatsOrderRow>((from, to) =>
    supabase
      .from('orders')
      .select('total_rs, status')
      .eq('account_id', accountId)
      .gte('created_at', windowStart)
      .range(from, to)
  );

  const conversations = await fetchAllPages<{ id: string }>((from, to) =>
    supabase
      .from('conversations')
      .select('id')
      .eq('account_id', accountId)
      .range(from, to)
  );
  const conversationIds = conversations.map((c) => c.id);

  const { count: openChats, error: chatsError } = await supabase
    .from('conversations')
    .select('id', { count: 'exact', head: true })
    .eq('account_id', accountId)
    .neq('status', 'closed');
  if (chatsError) throw new Error(chatsError.message);

  // Messages carry no account_id (RLS scopes them via their
  // conversation), so bot messages today are counted through
  // the account's conversation ids, chunked like
  // src/lib/team/performance.ts.
  let aiHandledToday = 0;
  if (conversationIds.length > 0) {
    const botToday = await fetchAllInChunks<{ id: string }, string>(
      conversationIds,
      (ids, from, to) =>
        supabase
          .from('messages')
          .select('id')
          .in('conversation_id', ids)
          .eq('sender_type', 'bot')
          .gte('created_at', windowStart)
          .range(from, to)
    );
    aiHandledToday = botToday.length;
  }

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Karachi',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(now);
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);

  return computeTvStats({
    ordersToday,
    openChats: openChats ?? 0,
    aiHandledToday,
    date: { year: get('year'), month: get('month'), day: get('day') },
    windowStart,
  });
}
