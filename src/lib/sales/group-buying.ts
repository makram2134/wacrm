/**
 * Group buying (Payments & Orders, Phase 2, feature 12).
 *
 * N customers join one group order for a service; when the member
 * count reaches the threshold the group completes: a group promo
 * code (GROUP-XXXXXX, discount_pct, one use per member, 7 days)
 * is created and every member gets a 'group_buy_ready' follow-up
 * with the code. It NEVER auto-creates orders for members — the
 * code is the discount, the member still places their own order.
 *
 * Prices are validated against the verified store list
 * (src/lib/store-prices.ts) at creation, same as subscriptions.
 */
import { randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { lookupStorePrice, type StorePriceEntry } from '@/lib/store-prices';
import { isMissingTableError } from './db';
import {
  addDays,
  createSalesPromoCode,
  findConversationId,
  formatTemplate,
  insertSalesFollowUp,
  type SalesFollowUpInsert,
} from './store-helpers';

/** User-visible strings — keys live in .phase2-i18n/worker-d.json. */
export const GROUP_BUYING_STRINGS = {
  'sales.groupOrders.readyWithCode':
    'Good news! Your group order for {service} is ready — {discount}% off with code {code}. Reply here to place your order with the discount!',
  'sales.groupOrders.readyWithoutCode':
    'Good news! Your group order for {service} is ready — the group is complete. Reply here to place your order!',
  'sales.groupOrders.notFound': 'group order not found',
  'sales.groupOrders.unavailable': 'group orders are not available yet',
  'sales.groupOrders.serviceRequired': 'service_name is required',
  'sales.groupOrders.unknownService':
    'service is not in the verified store price list',
  'sales.groupOrders.invalidPrice':
    'unit_price_rs must be one of the verified tiers for this service: Rs {tiers}',
  'sales.groupOrders.invalidQuantity':
    'quantity must be a whole number greater than 0',
  'sales.groupOrders.invalidThreshold':
    'threshold must be a whole number greater than 1',
  'sales.groupOrders.invalidDiscount':
    'discount_pct must be a whole number from 0 to 100',
  'sales.groupOrders.invalidExpiry': 'expires_at must be a valid date',
  'sales.groupOrders.contactRequired': 'contact_id is required',
  'sales.groupOrders.notOpen': 'group order is not open',
  'sales.groupOrders.expired': 'group order has expired',
  'sales.groupOrders.alreadyJoined':
    'contact has already joined this group order',
} as const;

export type GroupOrderStatus = 'open' | 'completed' | 'expired';

export interface GroupOrderRow {
  id: string;
  account_id: string;
  service_name: string;
  quantity: number;
  unit_price_rs: number;
  threshold: number;
  discount_pct: number;
  status: GroupOrderStatus;
  expires_at: string | null;
  created_at: string;
}

export interface GroupOrderSummary extends GroupOrderRow {
  member_count: number;
}

export interface GroupMemberRow {
  contact_id: string;
  order_id: string | null;
  joined_at: string;
}

export interface GroupOrderInput {
  service_name: string;
  quantity: number;
  unit_price_rs: number;
  threshold: number;
  discount_pct: number;
  expires_at: string | null;
}

/** Pure: how far a group is from its threshold. */
export function groupProgress(
  memberCount: number,
  threshold: number
): { count: number; threshold: number; remaining: number; reached: boolean } {
  return {
    count: memberCount,
    threshold,
    remaining: Math.max(0, threshold - memberCount),
    reached: memberCount >= threshold,
  };
}

/** Pure: a group promo code — GROUP- + 6 uppercase hex chars. */
export function buildGroupCode(): string {
  return `GROUP-${randomBytes(3).toString('hex').toUpperCase()}`;
}

/**
 * Pure: the group-ready message. With a 0% discount there is no
 * code to share (a 0-value promo code is invalid), so the text
 * says the group is complete without one.
 */
export function buildGroupReadyText(
  serviceName: string,
  discountPct: number,
  code: string | null
): string {
  if (code) {
    return formatTemplate(
      GROUP_BUYING_STRINGS['sales.groupOrders.readyWithCode'],
      { service: serviceName, discount: discountPct, code }
    );
  }
  return formatTemplate(
    GROUP_BUYING_STRINGS['sales.groupOrders.readyWithoutCode'],
    { service: serviceName }
  );
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * Validate a group-order create body. Same price rules as
 * subscriptions: verified service, verified tier. Threshold must
 * be above 1 — a group of one is not a group.
 */
export function validateGroupOrderInput(
  body: Record<string, unknown>,
  entries: StorePriceEntry[]
): { ok: true; values: GroupOrderInput } | { ok: false; error: string } {
  const serviceName =
    typeof body.service_name === 'string' ? body.service_name.trim() : '';
  if (!serviceName) {
    return {
      ok: false,
      error: GROUP_BUYING_STRINGS['sales.groupOrders.serviceRequired'],
    };
  }
  const entry = lookupStorePrice(entries, serviceName);
  if (!entry) {
    return {
      ok: false,
      error: GROUP_BUYING_STRINGS['sales.groupOrders.unknownService'],
    };
  }
  const unitPrice = body.unit_price_rs;
  if (
    typeof unitPrice !== 'number' ||
    !Number.isFinite(unitPrice) ||
    unitPrice <= 0 ||
    !entry.prices.includes(unitPrice)
  ) {
    return {
      ok: false,
      error: formatTemplate(
        GROUP_BUYING_STRINGS['sales.groupOrders.invalidPrice'],
        { tiers: entry.prices.join(' / Rs ') }
      ),
    };
  }
  const quantity = body.quantity === undefined ? 1 : body.quantity;
  if (!isPositiveInt(quantity)) {
    return {
      ok: false,
      error: GROUP_BUYING_STRINGS['sales.groupOrders.invalidQuantity'],
    };
  }
  const threshold = body.threshold;
  if (
    typeof threshold !== 'number' ||
    !Number.isInteger(threshold) ||
    threshold <= 1
  ) {
    return {
      ok: false,
      error: GROUP_BUYING_STRINGS['sales.groupOrders.invalidThreshold'],
    };
  }
  const discountPct = body.discount_pct === undefined ? 10 : body.discount_pct;
  if (
    typeof discountPct !== 'number' ||
    !Number.isInteger(discountPct) ||
    discountPct < 0 ||
    discountPct > 100
  ) {
    return {
      ok: false,
      error: GROUP_BUYING_STRINGS['sales.groupOrders.invalidDiscount'],
    };
  }
  let expiresAt: string | null = null;
  if (body.expires_at !== undefined && body.expires_at !== null) {
    if (
      typeof body.expires_at !== 'string' ||
      Number.isNaN(Date.parse(body.expires_at))
    ) {
      return {
        ok: false,
        error: GROUP_BUYING_STRINGS['sales.groupOrders.invalidExpiry'],
      };
    }
    expiresAt = new Date(body.expires_at).toISOString();
  }
  return {
    ok: true,
    values: {
      service_name: serviceName,
      quantity,
      unit_price_rs: unitPrice,
      threshold,
      discount_pct: discountPct,
      expires_at: expiresAt,
    },
  };
}

export interface GroupBuyingStore {
  get(groupOrderId: string): Promise<GroupOrderRow | null>;
  list(accountId: string): Promise<GroupOrderSummary[]>;
  create(
    input: GroupOrderInput & { account_id: string }
  ): Promise<GroupOrderRow>;
  listMembers(groupOrderId: string): Promise<GroupMemberRow[]>;
  countMembers(groupOrderId: string): Promise<number>;
  /** False when the contact is already a member (UNIQUE guard). */
  addMember(
    groupOrderId: string,
    contactId: string
  ): Promise<{ alreadyJoined: boolean }>;
  markCompleted(groupOrderId: string): Promise<void>;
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
  findConversationId(
    accountId: string,
    contactId: string
  ): Promise<string | null>;
  insertFollowUp(row: SalesFollowUpInsert): Promise<{ id: string } | null>;
}

export type JoinGroupResult =
  | {
      ok: true;
      joined: true;
      completed: false;
      memberCount: number;
      progress: ReturnType<typeof groupProgress>;
    }
  | {
      ok: true;
      joined: true;
      completed: true;
      memberCount: number;
      promoCode: string | null;
      notified: number;
      skipped: number;
    }
  | {
      ok: false;
      reason: 'not_found' | 'not_open' | 'expired' | 'already_joined';
    };

/**
 * Join logic (pure over the store): rejects a group that is not
 * open or has expired; the UNIQUE (group, contact) membership is
 * enforced by the store, which reports "already joined" instead
 * of crashing. When the member count reaches the threshold the
 * group completes: a GROUP- promo code is created (percent =
 * discount_pct, one use per member, 7 days) and every member gets
 * a 'group_buy_ready' follow-up with the code. Members without a
 * conversation are counted as skipped, not failed. NEVER creates
 * orders for members.
 */
export async function joinGroupOrder(
  store: GroupBuyingStore,
  args: { groupOrderId: string; contactId: string; now?: Date }
): Promise<JoinGroupResult> {
  const now = args.now ?? new Date();
  const group = await store.get(args.groupOrderId);
  if (!group) return { ok: false, reason: 'not_found' };
  if (group.status !== 'open') return { ok: false, reason: 'not_open' };
  if (group.expires_at && new Date(group.expires_at) <= now) {
    return { ok: false, reason: 'expired' };
  }
  const { alreadyJoined } = await store.addMember(
    args.groupOrderId,
    args.contactId
  );
  if (alreadyJoined) return { ok: false, reason: 'already_joined' };
  const count = await store.countMembers(args.groupOrderId);
  const progress = groupProgress(count, group.threshold);
  if (!progress.reached) {
    return {
      ok: true,
      joined: true,
      completed: false,
      memberCount: count,
      progress,
    };
  }

  let promoCode: string | null = null;
  if (group.discount_pct > 0) {
    const promo = await store.createPromoCode(
      {
        account_id: group.account_id,
        code: buildGroupCode(),
        discount_value: group.discount_pct,
        expires_at: addDays(now, 7).toISOString(),
        max_uses: count,
      },
      buildGroupCode
    );
    promoCode = promo.code;
  }
  await store.markCompleted(args.groupOrderId);

  const members = await store.listMembers(args.groupOrderId);
  let notified = 0;
  let skipped = 0;
  for (const member of members) {
    const conversationId = await store.findConversationId(
      group.account_id,
      member.contact_id
    );
    if (!conversationId) {
      skipped += 1;
      continue;
    }
    const inserted = await store.insertFollowUp({
      account_id: group.account_id,
      conversation_id: conversationId,
      contact_id: member.contact_id,
      service_name: group.service_name,
      kind: 'group_buy_ready',
      message_text: buildGroupReadyText(
        group.service_name,
        group.discount_pct,
        promoCode
      ),
      scheduled_for: now.toISOString(),
    });
    if (inserted) notified += 1;
    else skipped += 1;
  }
  return {
    ok: true,
    joined: true,
    completed: true,
    memberCount: count,
    promoCode,
    notified,
    skipped,
  };
}

// --- Supabase adapter -------------------------------------------

function toGroupOrderRow(row: Record<string, unknown>): GroupOrderRow {
  return {
    id: row.id as string,
    account_id: row.account_id as string,
    service_name: row.service_name as string,
    quantity: Number(row.quantity ?? 1),
    unit_price_rs: Number(row.unit_price_rs ?? 0),
    threshold: Number(row.threshold ?? 2),
    discount_pct: Number(row.discount_pct ?? 10),
    status: row.status as GroupOrderStatus,
    expires_at: (row.expires_at as string | null) ?? null,
    created_at: row.created_at as string,
  };
}

function toMemberRow(row: Record<string, unknown>): GroupMemberRow {
  return {
    contact_id: row.contact_id as string,
    order_id: (row.order_id as string | null) ?? null,
    joined_at: row.joined_at as string,
  };
}

/**
 * Supabase implementation of GroupBuyingStore. Reads tolerate a
 * missing table (migration 075 not applied yet) and return
 * [] / null; writes throw so the route can answer 500.
 */
export function createGroupBuyingStore(db: SupabaseClient): GroupBuyingStore {
  return {
    async get(groupOrderId) {
      const { data, error } = await db
        .from('group_orders')
        .select('*')
        .eq('id', groupOrderId)
        .maybeSingle();
      if (error) {
        if (isMissingTableError(error)) return null;
        throw error;
      }
      if (!data) return null;
      return toGroupOrderRow(data as Record<string, unknown>);
    },

    async list(accountId) {
      const { data, error } = await db
        .from('group_orders')
        .select('*')
        .eq('account_id', accountId)
        .order('created_at', { ascending: false });
      if (error) {
        if (isMissingTableError(error)) return [];
        throw error;
      }
      const rows = (data ?? []).map((row) =>
        toGroupOrderRow(row as Record<string, unknown>)
      );
      if (rows.length === 0) return [];
      const { data: members, error: membersError } = await db
        .from('group_order_members')
        .select('group_order_id')
        .in(
          'group_order_id',
          rows.map((r) => r.id)
        );
      if (membersError) {
        if (isMissingTableError(membersError)) {
          return rows.map((r) => ({ ...r, member_count: 0 }));
        }
        throw membersError;
      }
      const counts = new Map<string, number>();
      for (const m of (members ?? []) as { group_order_id: string }[]) {
        counts.set(m.group_order_id, (counts.get(m.group_order_id) ?? 0) + 1);
      }
      return rows.map((r) => ({
        ...r,
        member_count: counts.get(r.id) ?? 0,
      }));
    },

    async create(input) {
      const { data, error } = await db
        .from('group_orders')
        .insert({ ...input, status: 'open' })
        .select()
        .single();
      if (error || !data) {
        throw error ?? new Error('failed to create group order');
      }
      return toGroupOrderRow(data as Record<string, unknown>);
    },

    async listMembers(groupOrderId) {
      const { data, error } = await db
        .from('group_order_members')
        .select('contact_id, order_id, joined_at')
        .eq('group_order_id', groupOrderId)
        .order('joined_at', { ascending: true });
      if (error) {
        if (isMissingTableError(error)) return [];
        throw error;
      }
      return (data ?? []).map((row) =>
        toMemberRow(row as Record<string, unknown>)
      );
    },

    async countMembers(groupOrderId) {
      const { count, error } = await db
        .from('group_order_members')
        .select('id', { count: 'exact', head: true })
        .eq('group_order_id', groupOrderId);
      if (error) {
        if (isMissingTableError(error)) return 0;
        throw error;
      }
      return count ?? 0;
    },

    async addMember(groupOrderId, contactId) {
      const { error } = await db
        .from('group_order_members')
        .insert({ group_order_id: groupOrderId, contact_id: contactId });
      if (!error) return { alreadyJoined: false };
      if ((error as { code?: string }).code === '23505') {
        return { alreadyJoined: true };
      }
      throw error;
    },

    async markCompleted(groupOrderId) {
      const { error } = await db
        .from('group_orders')
        .update({ status: 'completed' })
        .eq('id', groupOrderId);
      if (error) throw error;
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

    findConversationId(accountId, contactId) {
      return findConversationId(db, accountId, contactId);
    },

    insertFollowUp(row) {
      return insertSalesFollowUp(db, row);
    },
  };
}
