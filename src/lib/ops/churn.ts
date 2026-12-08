/**
 * AI churn prediction (Phase 6, Ops, feature 2).
 *
 * Flags customers likely to stop buying, from order history and
 * recency. The output is an ESTIMATE — a heuristic score plus,
 * when an active AI config exists, an AI second opinion — never
 * a certainty. Every user-facing string (API response, UI copy)
 * must say "estimated" / "likely", and no automation may act on
 * a churn flag alone (no auto-message, no auto-discount).
 *
 * Heuristic (pure, always runs):
 *   - recency: days since the last non-cancelled order;
 *   - frequency: total non-cancelled orders;
 *   - trend: orders in the last 30 days vs the 30 days before.
 * Score 0–100 → risk low (<40), medium (40–69), high (>=70).
 * A contact with no orders at all is NOT a churn candidate —
 * they never bought, so there is nothing to stop.
 *
 * AI scoring (only when an active AI config exists): the top
 * heuristic candidates are sent to the account's configured
 * provider, which returns a risk label + one-line reason per
 * contact. The AI may only confirm or adjust the heuristic
 * risk — it never invents orders. Any provider failure, empty
 * reply or unparseable output falls back to the heuristic and
 * the response says so (`scoring: 'heuristic'`,
 * `ai_error` set). When no AI config exists the heuristic runs
 * alone and the response says `scoring: 'heuristic'`.
 *
 * Prices are NEVER invented here: totals are SUMs of the stored
 * `total_rs` column of non-cancelled orders only (unit_price_rs
 * * quantity, computed server-side from the verified store price
 * list, src/lib/store-prices.ts).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  generateReply,
  type GenerateArgs,
} from '@/lib/ai/generate';
import type { AiConfig } from '@/lib/ai/types';
import { fetchAllPages } from '@/lib/supabase/paged-query';

export type ChurnRisk = 'low' | 'medium' | 'high';

export const CHURN_RISK_HIGH_MIN = 70;
export const CHURN_RISK_MEDIUM_MIN = 40;

/** Max candidates sent to the AI for a second opinion. */
export const CHURN_AI_CANDIDATE_LIMIT = 20;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ChurnOrderRow {
  contact_id: string;
  total_rs: number;
  status: string;
  created_at: string;
}

export interface ChurnContact {
  id: string;
  name: string | null;
  phone: string;
}

export interface ChurnFeatures {
  contact_id: string;
  /** Non-cancelled orders ever. */
  order_count: number;
  /** Sum of stored total_rs over non-cancelled orders, in Rs. */
  total_spent_rs: number;
  last_order_at: string | null;
  days_since_last_order: number | null;
  orders_last_30d: number;
  orders_prior_30d: number;
  trend: 'up' | 'flat' | 'down';
}

export interface ChurnScore {
  /** 0–100 heuristic score. */
  score: number;
  risk: ChurnRisk;
  reasons: string[];
}

export interface AtRiskCustomer {
  contact_id: string;
  name: string | null;
  phone: string;
  features: ChurnFeatures;
  /** Heuristic score (always present). */
  heuristic: ChurnScore;
  /** Effective risk after any AI second opinion. */
  risk: ChurnRisk;
  /** Effective score after any AI second opinion. */
  score: number;
  reasons: string[];
  /** AI label when AI scoring ran for this contact. */
  ai_risk?: ChurnRisk;
  ai_reason?: string;
}

/**
 * Pure: per-contact order features. Cancelled orders are not
 * purchases and contribute nothing. Contacts with no orders are
 * omitted — they cannot churn.
 */
export function computeChurnFeatures(
  orders: readonly ChurnOrderRow[],
  now: Date = new Date()
): ChurnFeatures[] {
  const byContact = new Map<string, ChurnFeatures>();
  const window30 = now.getTime() - 30 * DAY_MS;
  const window60 = now.getTime() - 60 * DAY_MS;

  for (const order of orders) {
    if (order.status === 'cancelled') continue;
    const at = Date.parse(order.created_at);
    if (Number.isNaN(at)) continue;
    let features = byContact.get(order.contact_id);
    if (!features) {
      features = {
        contact_id: order.contact_id,
        order_count: 0,
        total_spent_rs: 0,
        last_order_at: null,
        days_since_last_order: null,
        orders_last_30d: 0,
        orders_prior_30d: 0,
        trend: 'flat',
      };
      byContact.set(order.contact_id, features);
    }
    features.order_count += 1;
    features.total_spent_rs += order.total_rs;
    if (!features.last_order_at || at > Date.parse(features.last_order_at)) {
      features.last_order_at = order.created_at;
    }
    if (at >= window30) features.orders_last_30d += 1;
    else if (at >= window60) features.orders_prior_30d += 1;
  }

  for (const features of byContact.values()) {
    if (features.last_order_at) {
      features.days_since_last_order = Math.max(
        0,
        Math.floor(
          (now.getTime() - Date.parse(features.last_order_at)) / DAY_MS
        )
      );
    }
    features.trend =
      features.orders_last_30d > features.orders_prior_30d
        ? 'up'
        : features.orders_last_30d < features.orders_prior_30d
          ? 'down'
          : 'flat';
  }

  return [...byContact.values()];
}

function riskForScore(score: number): ChurnRisk {
  if (score >= CHURN_RISK_HIGH_MIN) return 'high';
  if (score >= CHURN_RISK_MEDIUM_MIN) return 'medium';
  return 'low';
}

/**
 * Pure heuristic: recency + frequency + trend → score and risk.
 * This is an ESTIMATE of churn likelihood, not a prediction of
 * what the customer will do.
 */
export function scoreChurnRisk(features: ChurnFeatures): ChurnScore {
  let score = 0;
  const reasons: string[] = [];

  const days = features.days_since_last_order ?? 0;
  if (days >= 90) {
    score += 50;
    reasons.push(`no order in ${days} days`);
  } else if (days >= 60) {
    score += 40;
    reasons.push(`no order in ${days} days`);
  } else if (days >= 45) {
    score += 30;
    reasons.push(`no order in ${days} days`);
  } else if (days >= 30) {
    score += 20;
    reasons.push(`no order in ${days} days`);
  } else if (days >= 14) {
    score += 10;
    reasons.push(`no order in ${days} days`);
  }

  if (features.order_count === 1) {
    score += 10;
    reasons.push('only one order ever');
  }

  if (features.orders_prior_30d > 0 && features.orders_last_30d === 0) {
    score += 25;
    reasons.push('ordered in the previous 30 days but not the last 30');
  } else if (
    features.orders_prior_30d > 0 &&
    features.orders_last_30d < features.orders_prior_30d
  ) {
    score += 15;
    reasons.push('ordering slowed vs the previous 30 days');
  }

  const capped = Math.min(100, score);
  return { score: capped, risk: riskForScore(capped), reasons };
}

export function clampChurnLimit(value: unknown): number {
  const limit =
    typeof value === 'number' && Number.isFinite(value)
      ? Math.floor(value)
      : 50;
  return Math.min(100, Math.max(1, limit));
}

export function parseChurnMinRisk(value: unknown): ChurnRisk {
  return value === 'high' || value === 'low' ? value : 'medium';
}

/**
 * At-risk list from heuristic scoring only. `minRisk` filters
 * (default 'medium' — low-risk customers are not "at risk").
 * Sorted by score desc. No AI call is made here; the route
 * layers `applyAiChurnScoring` on top when a config exists.
 */
export async function getChurnList(
  supabase: SupabaseClient,
  accountId: string,
  opts: { minRisk?: ChurnRisk; limit?: number; now?: Date } = {}
): Promise<{ at_risk: AtRiskCustomer[]; evaluated: number }> {
  const minRisk = opts.minRisk ?? 'medium';
  const limit = clampChurnLimit(opts.limit);
  const now = opts.now ?? new Date();

  const contacts = await fetchAllPages<ChurnContact>((from, to) =>
    supabase
      .from('contacts')
      .select('id, name, phone')
      .eq('account_id', accountId)
      .range(from, to)
  );
  const contactById = new Map(contacts.map((c) => [c.id, c] as const));

  const orders = await fetchAllPages<ChurnOrderRow>((from, to) =>
    supabase
      .from('orders')
      .select('contact_id, total_rs, status, created_at')
      .eq('account_id', accountId)
      .range(from, to)
  );

  const features = computeChurnFeatures(orders, now);
  const atRisk: AtRiskCustomer[] = [];
  for (const f of features) {
    const heuristic = scoreChurnRisk(f);
    const rank = { low: 0, medium: 1, high: 2 } as const;
    if (rank[heuristic.risk] < rank[minRisk]) continue;
    const contact = contactById.get(f.contact_id);
    atRisk.push({
      contact_id: f.contact_id,
      name: contact?.name ?? null,
      phone: contact?.phone ?? '',
      features: f,
      heuristic,
      risk: heuristic.risk,
      score: heuristic.score,
      reasons: heuristic.reasons,
    });
  }

  atRisk.sort((a, b) => b.score - a.score);
  return { at_risk: atRisk.slice(0, limit), evaluated: features.length };
}

export type AiGenerateFn = (
  args: GenerateArgs
) => Promise<{ text: string }>;

/**
 * AI second opinion on the top heuristic candidates. The model
 * sees only aggregate stats (order counts, recency, trend, spend)
 * — never message content. It returns a JSON array of
 * { contact_id, risk, reason }. An AI label replaces the
 * effective risk/score (score nudged to the band midpoint so
 * sorting stays meaningful); the heuristic stays visible in
 * `heuristic` so the estimate is auditable. Any failure —
 * provider error, empty reply, unparseable JSON — returns
 * ok: false and the caller keeps the heuristic.
 */
export async function applyAiChurnScoring(
  config: AiConfig,
  candidates: readonly AtRiskCustomer[],
  generate: AiGenerateFn = generateReply
): Promise<{
  scored: AtRiskCustomer[];
  ok: boolean;
  error?: string;
}> {
  const top = candidates.slice(0, CHURN_AI_CANDIDATE_LIMIT);
  if (top.length === 0) return { scored: [...candidates], ok: true };

  const stats = top.map((c) => ({
    contact_id: c.contact_id,
    orders: c.features.order_count,
    total_spent_rs: c.features.total_spent_rs,
    days_since_last_order: c.features.days_since_last_order,
    orders_last_30d: c.features.orders_last_30d,
    orders_prior_30d: c.features.orders_prior_30d,
    heuristic_risk: c.heuristic.risk,
    heuristic_score: c.heuristic.score,
  }));

  try {
    const result = await generate({
      config,
      systemPrompt:
        'You estimate customer churn risk from order-history stats. ' +
        'Reply with a JSON array ONLY, no other text. Each entry: ' +
        '{"contact_id": string, "risk": "low" | "medium" | "high", ' +
        '"reason": string (one short sentence, plain language)}. ' +
        'Base the risk ONLY on the stats given: long gaps since the ' +
        'last order and a falling order trend mean higher risk. ' +
        'Never claim certainty; this is an estimate.',
      messages: [
        {
          role: 'user',
          content:
            'Estimate churn risk for these customers (JSON array only):\n' +
            JSON.stringify(stats),
        },
      ],
    });

    const match = result.text.match(/\[[\s\S]*\]/);
    if (!match) {
      return {
        scored: [...candidates],
        ok: false,
        error: 'AI reply contained no JSON array',
      };
    }
    const parsed: unknown = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) {
      return {
        scored: [...candidates],
        ok: false,
        error: 'AI reply was not a JSON array',
      };
    }

    const aiById = new Map<string, { risk: ChurnRisk; reason: string }>();
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.contact_id !== 'string') continue;
      if (e.risk !== 'low' && e.risk !== 'medium' && e.risk !== 'high') {
        continue;
      }
      aiById.set(e.contact_id, {
        risk: e.risk,
        reason: typeof e.reason === 'string' ? e.reason : '',
      });
    }
    if (aiById.size === 0) {
      return {
        scored: [...candidates],
        ok: false,
        error: 'AI reply had no usable risk labels',
      };
    }

    const bandMidpoint: Record<ChurnRisk, number> = {
      low: 20,
      medium: 55,
      high: 85,
    };
    const scored = candidates.map((c) => {
      const ai = aiById.get(c.contact_id);
      if (!ai) return c;
      return {
        ...c,
        risk: ai.risk,
        score: bandMidpoint[ai.risk],
        ai_risk: ai.risk,
        ai_reason: ai.reason || undefined,
        reasons: ai.reason
          ? [...c.reasons, `AI estimate: ${ai.reason}`]
          : c.reasons,
      };
    });
    return { scored, ok: true };
  } catch (err) {
    return {
      scored: [...candidates],
      ok: false,
      error: err instanceof Error ? err.message : 'AI scoring failed',
    };
  }
}
