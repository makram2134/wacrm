/**
 * Contact badges (Phase 4, features 12 + 15) — VIP queue and the
 * Verified Buyer mark.
 *
 * VIP is a stored flag (`contacts.is_vip`, migration 077). Verified
 * Buyer is computed: at least one order with status `delivered` —
 * no column, so it can never go stale. The lead-score band chip
 * classes live here too so the sidebar and the list agree.
 *
 * `is_vip` is not on the shared `Contact` type yet (the column
 * lands with migration 077), so these helpers read it through a
 * narrow `{ is_vip?: boolean }` intersection instead of editing
 * the shared type — the inbox already selects `contacts(*)` via
 * CONVERSATION_SELECT, so the flag rides along for free once the
 * column exists.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingTableError } from '@/lib/sales/db';
import { fetchAllPages } from '@/lib/supabase/paged-query';
import type { LeadBand } from './lead-scoring';

/**
 * True when the contact row carries the VIP flag. Takes `unknown`
 * on purpose: the shared `Contact` type has no `is_vip` yet (the
 * column lands with migration 077), and a weak all-optional object
 * type (`{ is_vip?: boolean }`) would reject `Contact` values
 * outright (TS2559 — no properties in common).
 */
export function isVipContact(contact: unknown): boolean {
  return (
    typeof contact === 'object' &&
    contact !== null &&
    (contact as { is_vip?: unknown }).is_vip === true
  );
}

/** True when the contact has at least one delivered order. */
export function isVerifiedBuyer(deliveredOrderCount: number): boolean {
  return deliveredOrderCount > 0;
}

export interface ContactBadges {
  vip: boolean;
  verifiedBuyer: boolean;
}

export function getContactBadges(input: {
  isVip: boolean;
  deliveredOrderCount: number;
}): ContactBadges {
  return {
    vip: input.isVip,
    verifiedBuyer: isVerifiedBuyer(input.deliveredOrderCount),
  };
}

/**
 * Verified-buyer check for one contact. A missing `orders` table
 * (pre-069) reads as "not verified", never a 500.
 */
export async function fetchVerifiedBuyer(
  db: SupabaseClient,
  accountId: string,
  contactId: string
): Promise<boolean> {
  try {
    const rows = await fetchAllPages<{ id: string }>((from, to) =>
      db
        .from('orders')
        .select('id')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .eq('status', 'delivered')
        .order('id')
        .range(from, to)
    );
    return rows.length > 0;
  } catch (err) {
    if (isMissingTableError(err)) return false;
    throw err;
  }
}

/**
 * VIP-first inbox ordering (feature 12): VIP conversations sort
 * above all others, keeping their existing order (last_message_at
 * desc from the list query) within each group. Stable — a
 * non-VIP row never jumps over another non-VIP row.
 */
export function sortVipFirst<T extends { contact?: unknown }>(
  conversations: readonly T[]
): T[] {
  return [...conversations].sort((a, b) => {
    const aVip = isVipContact(a.contact) ? 0 : 1;
    const bVip = isVipContact(b.contact) ? 0 : 1;
    return aVip - bVip;
  });
}

/** Chip colours for a lead-score band (used by the sidebar). */
export const LEAD_BAND_CHIP_CLASS: Record<LeadBand, string> = {
  hot: 'bg-red-500/10 text-red-600 dark:text-red-400',
  warm: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
  cold: 'bg-muted text-muted-foreground',
};
