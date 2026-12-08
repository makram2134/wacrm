/**
 * Reseller / affiliate panel (Phase 6, Ops, feature 1).
 *
 * An affiliate IS a referrer from the Phase 1 referral system
 * (src/lib/sales/referrals.ts + the `referrals` table, migration
 * 074): a contact whose deterministic code ('AH-' + the first 6
 * hex characters of their UUID) brought in another contact. NO
 * new `affiliates` table was created, because the referrals
 * table already carries everything an affiliate panel needs:
 *
 *   - referrer_contact_id / referred_contact_id — who referred whom;
 *   - referral_code — the deterministic AH-xxxxxx code;
 *   - status ('pending' | 'rewarded') + discount_rs — the reward state;
 *   - orders carry contact_id + total_rs + status, so referred
 *     customers' orders and revenue are computed from rows that
 *     already exist.
 *
 * A separate table would duplicate that relationship and drift
 * from it. The only thing the referrals system did not have was
 * a shareable link, so this module adds one: a generic WhatsApp
 * share link (`https://wa.me/?text=...`, no store number baked
 * in — there is no storefront URL in the codebase) carrying the
 * affiliate's code in the message text.
 *
 * Prices are NEVER invented here: revenue is the SUM of the
 * stored `total_rs` column of non-cancelled orders only
 * (unit_price_rs * quantity, computed server-side from the
 * verified store price list, src/lib/store-prices.ts).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { referralCodeForContact } from '@/lib/sales/referrals';
import { isMissingTableError } from '@/lib/sales/db';
import { fetchAllPages } from '@/lib/supabase/paged-query';

export interface AffiliateReferralRow {
  referrer_contact_id: string;
  referred_contact_id: string;
  referral_code: string;
  status: string;
  discount_rs: number | null;
  created_at: string;
}

export interface AffiliateOrderRow {
  contact_id: string;
  total_rs: number;
  status: string;
  created_at: string;
}

export interface AffiliateContact {
  id: string;
  name: string | null;
  phone: string;
}

export interface ReferredCustomer {
  contact_id: string;
  name: string | null;
  phone: string;
  status: string;
  /** Reward paid for this referral, in Rs (0 while pending). */
  discount_rs: number;
  referred_at: string;
  /** Non-cancelled orders placed by this referred customer. */
  orders: number;
  /** Sum of stored total_rs over those orders, in Rs. */
  revenue_rs: number;
}

export interface AffiliateSummary {
  referrer_contact_id: string;
  name: string | null;
  phone: string;
  referral_code: string;
  /** Generic WhatsApp share link carrying the referral code. */
  referral_link: string;
  /** Referred customers (rows in the referrals table). */
  referred_count: number;
  /** Of those, how many reached status 'rewarded'. */
  rewarded_count: number;
  /** Sum of discount_rs paid out for this affiliate's referrals. */
  total_discount_rs: number;
  /** Non-cancelled orders across all referred customers. */
  referred_orders: number;
  /** Sum of stored total_rs across those orders, in Rs. */
  referred_revenue_rs: number;
  referred: ReferredCustomer[];
}

/**
 * Build the shareable referral link for a code: a generic
 * WhatsApp share link (opens the contact picker) whose message
 * carries the code. No store number is baked in — the account's
 * WhatsApp number is not a code-level constant anywhere in the
 * repo, so inventing one here would be wrong.
 */
export function buildReferralLink(code: string, message?: string): string {
  const text =
    message ?? `Hi! Use my referral code ${code} when you order.`;
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}

/**
 * Pure: affiliate summaries from referral + order + contact
 * rows. A contact only appears when they have at least one
 * referral row. Cancelled orders contribute nothing to orders
 * or revenue. Sorted by referred count, then revenue, desc.
 */
export function computeAffiliateSummaries(
  referrals: readonly AffiliateReferralRow[],
  orders: readonly AffiliateOrderRow[],
  contacts: readonly AffiliateContact[]
): AffiliateSummary[] {
  const contactById = new Map(
    contacts.map((c) => [c.id, c] as const)
  );

  const ordersByContact = new Map<
    string,
    { orders: number; revenue_rs: number }
  >();
  for (const order of orders) {
    if (order.status === 'cancelled') continue;
    const agg = ordersByContact.get(order.contact_id) ?? {
      orders: 0,
      revenue_rs: 0,
    };
    agg.orders += 1;
    agg.revenue_rs += order.total_rs;
    ordersByContact.set(order.contact_id, agg);
  }

  const byReferrer = new Map<string, AffiliateSummary>();
  for (const referral of referrals) {
    const referrer = contactById.get(referral.referrer_contact_id);
    const referred = contactById.get(referral.referred_contact_id);
    const orderAgg = ordersByContact.get(referral.referred_contact_id) ?? {
      orders: 0,
      revenue_rs: 0,
    };
    let summary = byReferrer.get(referral.referrer_contact_id);
    if (!summary) {
      const code =
        referral.referral_code ||
        referralCodeForContact({ id: referral.referrer_contact_id });
      summary = {
        referrer_contact_id: referral.referrer_contact_id,
        name: referrer?.name ?? null,
        phone: referrer?.phone ?? '',
        referral_code: code,
        referral_link: buildReferralLink(code),
        referred_count: 0,
        rewarded_count: 0,
        total_discount_rs: 0,
        referred_orders: 0,
        referred_revenue_rs: 0,
        referred: [],
      };
      byReferrer.set(referral.referrer_contact_id, summary);
    }
    summary.referred_count += 1;
    if (referral.status === 'rewarded') summary.rewarded_count += 1;
    summary.total_discount_rs += referral.discount_rs ?? 0;
    summary.referred_orders += orderAgg.orders;
    summary.referred_revenue_rs += orderAgg.revenue_rs;
    summary.referred.push({
      contact_id: referral.referred_contact_id,
      name: referred?.name ?? null,
      phone: referred?.phone ?? '',
      status: referral.status,
      discount_rs: referral.discount_rs ?? 0,
      referred_at: referral.created_at,
      orders: orderAgg.orders,
      revenue_rs: orderAgg.revenue_rs,
    });
  }

  return [...byReferrer.values()].sort(
    (a, b) =>
      b.referred_count - a.referred_count ||
      b.referred_revenue_rs - a.referred_revenue_rs
  );
}

/**
 * Affiliate panel data for the account: every referrer with
 * their referred customers and those customers' orders. A
 * missing referrals table (migration 074 not applied) reads as
 * an empty list, like GET /api/sales/referrals.
 */
export async function getAffiliates(
  supabase: SupabaseClient,
  accountId: string
): Promise<{ affiliates: AffiliateSummary[] }> {
  const { data: referralRows, error: referralsError } = await supabase
    .from('referrals')
    .select(
      'referrer_contact_id, referred_contact_id, referral_code, status, discount_rs, created_at'
    )
    .eq('account_id', accountId)
    .order('created_at', { ascending: false });

  if (referralsError) {
    if (isMissingTableError(referralsError)) {
      return { affiliates: [] };
    }
    throw new Error(referralsError.message);
  }

  const referrals = (referralRows ?? []) as AffiliateReferralRow[];
  if (referrals.length === 0) return { affiliates: [] };

  const contactIds = [
    ...new Set(
      referrals.flatMap((r) => [
        r.referrer_contact_id,
        r.referred_contact_id,
      ])
    ),
  ];
  const { data: contactRows } = await supabase
    .from('contacts')
    .select('id, name, phone')
    .eq('account_id', accountId)
    .in('id', contactIds);
  const contacts = (contactRows ?? []) as AffiliateContact[];

  const referredIds = [
    ...new Set(referrals.map((r) => r.referred_contact_id)),
  ];
  const orders = await fetchAllPages<AffiliateOrderRow>((from, to) =>
    supabase
      .from('orders')
      .select('contact_id, total_rs, status, created_at')
      .eq('account_id', accountId)
      .in('contact_id', referredIds)
      .range(from, to)
  );

  return {
    affiliates: computeAffiliateSummaries(referrals, orders, contacts),
  };
}
