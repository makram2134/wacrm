/**
 * Lucky draws (Payments & Orders, Phase 2, feature 13).
 *
 * A draw is attached to a broadcast. The winner is picked from
 * the broadcast RESPONDERS and receives a single-use 10% promo
 * code (LUCKY-XXXXXX, 7 days). The draw API returns the winner +
 * code; the agent notifies the winner — nothing is auto-sent
 * from the draw.
 *
 * What "responders" means (honest definition, from what the
 * tables actually store)
 * -----------------------------------------------
 * A responder is a contact with a `broadcast_recipients` row for
 * the draw's `broadcast_id` whose `status` is `'replied'`.
 * That status is set by the inbound webhook
 * (src/lib/whatsapp/broadcast-recipient-webhook.ts), which marks
 * a recipient 'replied' (+ replied_at) when the customer replies
 * to the broadcast message. No reply tracking, no message
 * scanning, no guessing: the draw pool is exactly the recipients
 * the webhook recorded as having replied.
 *
 * Consequences, stated plainly:
 * - A draw with no `broadcast_id` has no responders and cannot
 *   be drawn (result: no_responders).
 * - A broadcast nobody replied to cannot be drawn either.
 * - `broadcast_recipients.status` only moves to 'replied' for
 *   replies the webhook saw; a reply that arrived before the
 *   webhook existed, or one the webhook missed, is not in the
 *   pool. That is a known gap, not a silent one.
 */
import { randomBytes, randomInt } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { isMissingTableError } from './db';
import { addDays, createSalesPromoCode } from './store-helpers';

/** User-visible strings — keys live in .phase2-i18n/worker-d.json. */
export const LUCKY_DRAW_STRINGS = {
  'sales.luckyDraws.notFound': 'lucky draw not found',
  'sales.luckyDraws.unavailable': 'lucky draws are not available yet',
  'sales.luckyDraws.alreadyDrawn': 'lucky draw has already been drawn',
  'sales.luckyDraws.cancelled': 'lucky draw was cancelled',
  'sales.luckyDraws.noResponders': 'no responders for this lucky draw yet',
  'sales.luckyDraws.broadcastNotFound': 'broadcast not found',
} as const;

export type LuckyDrawStatus = 'open' | 'drawn' | 'cancelled';

export interface LuckyDrawRow {
  id: string;
  account_id: string;
  broadcast_id: string | null;
  status: LuckyDrawStatus;
  winner_contact_id: string | null;
  promo_code_id: string | null;
  created_at: string;
  drawn_at: string | null;
}

/** The winner's reward: a single-use 10% code, 7 days. */
export const LUCKY_DRAW_DISCOUNT_PCT = 10;
export const LUCKY_DRAW_CODE_TTL_DAYS = 7;

/**
 * Pure: pick one responder at random (node:crypto — uniform,
 * not Math.random). Throws on an empty list: there is no winner
 * to pick, and silently returning one would be a lie.
 */
export function pickWinner(responders: string[]): string {
  if (responders.length === 0) {
    throw new Error('cannot pick a winner: no responders');
  }
  return responders[randomInt(responders.length)];
}

/** Pure: a winner promo code — LUCKY- + 6 uppercase hex chars. */
export function buildWinnerCode(): string {
  return `LUCKY-${randomBytes(3).toString('hex').toUpperCase()}`;
}

export interface LuckyDrawStore {
  list(accountId: string): Promise<LuckyDrawRow[]>;
  create(input: {
    account_id: string;
    broadcast_id: string | null;
  }): Promise<LuckyDrawRow>;
  get(id: string, accountId: string): Promise<LuckyDrawRow | null>;
  /**
   * Responder contact ids for a broadcast: broadcast_recipients
   * rows with status 'replied' (see the header definition).
   * Distinct contacts, in recipient order.
   */
  listResponders(broadcastId: string): Promise<string[]>;
  createPromoCode(
    input: {
      account_id: string;
      code: string;
      discount_value: number;
      expires_at: string;
      max_uses: number;
    },
    regenerateCode: () => string
  ): Promise<{ id: string; code: string }>;
  markDrawn(
    id: string,
    accountId: string,
    winnerContactId: string,
    promoCodeId: string,
    drawnAt: string
  ): Promise<LuckyDrawRow | null>;
}

export type DrawResult =
  | {
      ok: true;
      draw: LuckyDrawRow;
      winnerContactId: string;
      promoCode: string;
    }
  | {
      ok: false;
      reason: 'not_found' | 'already_drawn' | 'cancelled' | 'no_responders';
    };

/**
 * Draw flow (pure over the store): reject a draw that is already
 * drawn or cancelled, or one with no responders; otherwise pick
 * a winner, create the single-use 10% promo code (7 days) and
 * mark the draw 'drawn' with winner + code + drawn_at. The
 * winner is NOT messaged here — the agent notifies them.
 */
export async function performDraw(
  store: LuckyDrawStore,
  args: { drawId: string; accountId: string; now?: Date }
): Promise<DrawResult> {
  const now = args.now ?? new Date();
  const draw = await store.get(args.drawId, args.accountId);
  if (!draw) return { ok: false, reason: 'not_found' };
  if (draw.status === 'drawn') return { ok: false, reason: 'already_drawn' };
  if (draw.status === 'cancelled') return { ok: false, reason: 'cancelled' };
  const responders = draw.broadcast_id
    ? await store.listResponders(draw.broadcast_id)
    : [];
  if (responders.length === 0) return { ok: false, reason: 'no_responders' };
  const winnerContactId = pickWinner(responders);
  const promo = await store.createPromoCode(
    {
      account_id: draw.account_id,
      code: buildWinnerCode(),
      discount_value: LUCKY_DRAW_DISCOUNT_PCT,
      expires_at: addDays(now, LUCKY_DRAW_CODE_TTL_DAYS).toISOString(),
      max_uses: 1,
    },
    buildWinnerCode
  );
  const updated = await store.markDrawn(
    draw.id,
    draw.account_id,
    winnerContactId,
    promo.id,
    now.toISOString()
  );
  return {
    ok: true,
    draw: updated ?? {
      ...draw,
      status: 'drawn',
      winner_contact_id: winnerContactId,
      promo_code_id: promo.id,
      drawn_at: now.toISOString(),
    },
    winnerContactId,
    promoCode: promo.code,
  };
}

// --- Supabase adapter -------------------------------------------

function toLuckyDrawRow(row: Record<string, unknown>): LuckyDrawRow {
  return {
    id: row.id as string,
    account_id: row.account_id as string,
    broadcast_id: (row.broadcast_id as string | null) ?? null,
    status: row.status as LuckyDrawStatus,
    winner_contact_id: (row.winner_contact_id as string | null) ?? null,
    promo_code_id: (row.promo_code_id as string | null) ?? null,
    created_at: row.created_at as string,
    drawn_at: (row.drawn_at as string | null) ?? null,
  };
}

/**
 * Supabase implementation of LuckyDrawStore. Reads tolerate a
 * missing table (migration 075 not applied yet) and return
 * [] / null; writes throw so the route can answer 500.
 */
export function createLuckyDrawStore(db: SupabaseClient): LuckyDrawStore {
  return {
    async list(accountId) {
      const { data, error } = await db
        .from('lucky_draws')
        .select('*')
        .eq('account_id', accountId)
        .order('created_at', { ascending: false });
      if (error) {
        if (isMissingTableError(error)) return [];
        throw error;
      }
      return (data ?? []).map((row) =>
        toLuckyDrawRow(row as Record<string, unknown>)
      );
    },

    async create(input) {
      const { data, error } = await db
        .from('lucky_draws')
        .insert({ ...input, status: 'open' })
        .select()
        .single();
      if (error || !data) {
        throw error ?? new Error('failed to create lucky draw');
      }
      return toLuckyDrawRow(data as Record<string, unknown>);
    },

    async get(id, accountId) {
      const { data, error } = await db
        .from('lucky_draws')
        .select('*')
        .eq('id', id)
        .eq('account_id', accountId)
        .maybeSingle();
      if (error) {
        if (isMissingTableError(error)) return null;
        throw error;
      }
      if (!data) return null;
      return toLuckyDrawRow(data as Record<string, unknown>);
    },

    async listResponders(broadcastId) {
      const { data, error } = await db
        .from('broadcast_recipients')
        .select('contact_id')
        .eq('broadcast_id', broadcastId)
        .eq('status', 'replied')
        .order('replied_at', { ascending: true });
      if (error) {
        if (isMissingTableError(error)) return [];
        throw error;
      }
      const seen = new Set<string>();
      const responders: string[] = [];
      for (const row of (data ?? []) as { contact_id: string }[]) {
        if (!seen.has(row.contact_id)) {
          seen.add(row.contact_id);
          responders.push(row.contact_id);
        }
      }
      return responders;
    },

    createPromoCode(input, regenerateCode) {
      return createSalesPromoCode(
        db,
        {
          account_id: input.account_id,
          code: input.code,
          discount_value: input.discount_value,
          expires_at: input.expires_at,
          max_uses: input.max_uses,
        },
        regenerateCode
      );
    },

    async markDrawn(id, accountId, winnerContactId, promoCodeId, drawnAt) {
      const { data, error } = await db
        .from('lucky_draws')
        .update({
          status: 'drawn',
          winner_contact_id: winnerContactId,
          promo_code_id: promoCodeId,
          drawn_at: drawnAt,
        })
        .eq('id', id)
        .eq('account_id', accountId)
        .select()
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      return toLuckyDrawRow(data as Record<string, unknown>);
    },
  };
}
