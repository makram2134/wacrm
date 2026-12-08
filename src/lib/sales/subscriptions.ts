/**
 * Subscriptions (Payments & Orders, Phase 2, feature 11).
 *
 * Recurring services (e.g. CapCut monthly): the run-due runner
 * reminds the customer before next_renewal_at and drafts the
 * renewal follow-up. It NEVER auto-creates an order — reminder
 * + draft only; the agent places the renewal order.
 *
 * Prices are validated against the verified store list
 * (src/lib/store-prices.ts) at creation: the service must match
 * a store entry and unit_price_rs must be one of its tiers.
 * Nothing is ever invented.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { lookupStorePrice, type StorePriceEntry } from '@/lib/store-prices';
import { isMissingTableError } from './db';
import {
  addDays,
  findConversationId,
  formatTemplate,
  hasPendingFollowUpOfKind,
  insertSalesFollowUp,
  type SalesFollowUpInsert,
} from './store-helpers';

/** User-visible strings — keys live in .phase2-i18n/worker-d.json. */
export const SUBSCRIPTION_STRINGS = {
  'sales.subscriptions.renewalReminder':
    'Salam! Your {service} subscription (Rs {total}) renews on {date}. Reply here if you want to renew, pause, or change it. Shukriya!',
  'sales.subscriptions.notFound': 'subscription not found',
  'sales.subscriptions.unavailable': 'subscriptions are not available yet',
  'sales.subscriptions.contactRequired': 'contact_id is required',
  'sales.subscriptions.serviceRequired': 'service_name is required',
  'sales.subscriptions.unknownService':
    'service is not in the verified store price list',
  'sales.subscriptions.invalidPrice':
    'unit_price_rs must be one of the verified tiers for this service: Rs {tiers}',
  'sales.subscriptions.invalidQuantity':
    'quantity must be a whole number greater than 0',
  'sales.subscriptions.invalidInterval':
    'interval_days must be a whole number greater than 0',
  'sales.subscriptions.invalidRenewalDate':
    'next_renewal_at must be a valid date',
  'sales.subscriptions.invalidIsActive': 'is_active must be true or false',
} as const;

export interface SubscriptionRow {
  id: string;
  account_id: string;
  contact_id: string;
  service_name: string;
  quantity: number;
  unit_price_rs: number;
  interval_days: number;
  next_renewal_at: string;
  is_active: boolean;
  last_order_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface SubscriptionInput {
  contact_id: string;
  service_name: string;
  quantity: number;
  unit_price_rs: number;
  interval_days: number;
  next_renewal_at: string;
}

/** Pure: the next renewal date, one interval after `from`. */
export function nextRenewalAt(from: Date, intervalDays: number): Date {
  return addDays(from, intervalDays);
}

/**
 * Pure: the renewal reminder draft — service, total price and
 * renewal date, nothing invented. The date is ISO (YYYY-MM-DD)
 * so the draft is identical in every timezone.
 */
export function buildRenewalText(
  serviceName: string,
  totalRs: number,
  renewalDate: Date
): string {
  return formatTemplate(
    SUBSCRIPTION_STRINGS['sales.subscriptions.renewalReminder'],
    {
      service: serviceName,
      total: totalRs,
      date: renewalDate.toISOString().slice(0, 10),
    }
  );
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * Validate a subscription create body. The service must match a
 * verified store-price entry and the unit price must be one of
 * its tiers — anything else is rejected, never guessed.
 */
export function validateSubscriptionInput(
  body: Record<string, unknown>,
  entries: StorePriceEntry[],
  now: Date = new Date()
): { ok: true; values: SubscriptionInput } | { ok: false; error: string } {
  const contactId =
    typeof body.contact_id === 'string' ? body.contact_id.trim() : '';
  if (!contactId) {
    return {
      ok: false,
      error: SUBSCRIPTION_STRINGS['sales.subscriptions.contactRequired'],
    };
  }
  const serviceName =
    typeof body.service_name === 'string' ? body.service_name.trim() : '';
  if (!serviceName) {
    return {
      ok: false,
      error: SUBSCRIPTION_STRINGS['sales.subscriptions.serviceRequired'],
    };
  }
  const entry = lookupStorePrice(entries, serviceName);
  if (!entry) {
    return {
      ok: false,
      error: SUBSCRIPTION_STRINGS['sales.subscriptions.unknownService'],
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
        SUBSCRIPTION_STRINGS['sales.subscriptions.invalidPrice'],
        { tiers: entry.prices.join(' / Rs ') }
      ),
    };
  }
  const quantity = body.quantity === undefined ? 1 : body.quantity;
  if (!isPositiveInt(quantity)) {
    return {
      ok: false,
      error: SUBSCRIPTION_STRINGS['sales.subscriptions.invalidQuantity'],
    };
  }
  const intervalDays =
    body.interval_days === undefined ? 30 : body.interval_days;
  if (!isPositiveInt(intervalDays)) {
    return {
      ok: false,
      error: SUBSCRIPTION_STRINGS['sales.subscriptions.invalidInterval'],
    };
  }
  let nextRenewal = addDays(now, intervalDays);
  if (body.next_renewal_at !== undefined) {
    if (
      typeof body.next_renewal_at !== 'string' ||
      Number.isNaN(Date.parse(body.next_renewal_at))
    ) {
      return {
        ok: false,
        error: SUBSCRIPTION_STRINGS['sales.subscriptions.invalidRenewalDate'],
      };
    }
    nextRenewal = new Date(body.next_renewal_at);
  }
  return {
    ok: true,
    values: {
      contact_id: contactId,
      service_name: serviceName,
      quantity,
      unit_price_rs: unitPrice,
      interval_days: intervalDays,
      next_renewal_at: nextRenewal.toISOString(),
    },
  };
}

export interface SubscriptionsStore {
  list(accountId: string): Promise<SubscriptionRow[]>;
  /** Active subscriptions with next_renewal_at <= beforeIso (all accounts). */
  listDue(beforeIso: string): Promise<SubscriptionRow[]>;
  create(
    input: SubscriptionInput & { account_id: string }
  ): Promise<SubscriptionRow>;
  update(
    id: string,
    accountId: string,
    patch: Partial<Pick<SubscriptionRow, 'is_active' | 'next_renewal_at'>>
  ): Promise<SubscriptionRow | null>;
  findConversationId(
    accountId: string,
    contactId: string
  ): Promise<string | null>;
  hasPendingRenewalReminder(conversationId: string): Promise<boolean>;
  insertFollowUp(row: SalesFollowUpInsert): Promise<{ id: string } | null>;
}

export interface SubscriptionRunSummary {
  processed: number;
  reminded: number;
  skipped: number;
}

function emptySummary(): SubscriptionRunSummary {
  return { processed: 0, reminded: 0, skipped: 0 };
}

/**
 * Runner logic (pure over the store): for each active
 * subscription renewing within `daysBefore` days, insert one
 * 'subscription_renewal' follow-up (due at next_renewal_at) and
 * advance next_renewal_at by interval_days. Skips (never a
 * crash): no conversation for the contact, a pending renewal
 * reminder already exists for the conversation (max one reminder
 * per renewal), or the insert lost a race. NEVER creates an
 * order — reminder + draft only.
 */
export async function runDueSubscriptions(
  store: SubscriptionsStore,
  opts: { now?: Date; daysBefore?: number } = {}
): Promise<SubscriptionRunSummary> {
  const now = opts.now ?? new Date();
  const daysBefore = opts.daysBefore ?? 3;
  const summary = emptySummary();
  const due = await store.listDue(addDays(now, daysBefore).toISOString());
  for (const sub of due) {
    summary.processed += 1;
    if (!sub.is_active) {
      summary.skipped += 1;
      continue;
    }
    const conversationId = await store.findConversationId(
      sub.account_id,
      sub.contact_id
    );
    if (!conversationId) {
      summary.skipped += 1;
      continue;
    }
    if (await store.hasPendingRenewalReminder(conversationId)) {
      summary.skipped += 1;
      continue;
    }
    const renewalAt = new Date(sub.next_renewal_at);
    const inserted = await store.insertFollowUp({
      account_id: sub.account_id,
      conversation_id: conversationId,
      contact_id: sub.contact_id,
      service_name: sub.service_name,
      kind: 'subscription_renewal',
      message_text: buildRenewalText(
        sub.service_name,
        sub.quantity * sub.unit_price_rs,
        renewalAt
      ),
      scheduled_for: renewalAt.toISOString(),
    });
    if (!inserted) {
      summary.skipped += 1;
      continue;
    }
    await store.update(sub.id, sub.account_id, {
      next_renewal_at: nextRenewalAt(
        renewalAt,
        sub.interval_days
      ).toISOString(),
    });
    summary.reminded += 1;
  }
  return summary;
}

// --- Supabase adapter -------------------------------------------

function toSubscriptionRow(row: Record<string, unknown>): SubscriptionRow {
  return {
    id: row.id as string,
    account_id: row.account_id as string,
    contact_id: row.contact_id as string,
    service_name: row.service_name as string,
    quantity: Number(row.quantity ?? 1),
    unit_price_rs: Number(row.unit_price_rs ?? 0),
    interval_days: Number(row.interval_days ?? 30),
    next_renewal_at: row.next_renewal_at as string,
    is_active: row.is_active === true,
    last_order_id: (row.last_order_id as string | null) ?? null,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}

/**
 * Supabase implementation of SubscriptionsStore. Reads tolerate
 * a missing table (migration 075 not applied yet) and return [];
 * writes throw so the route can answer 500.
 */
export function createSubscriptionsStore(
  db: SupabaseClient
): SubscriptionsStore {
  return {
    async list(accountId) {
      const { data, error } = await db
        .from('subscriptions')
        .select('*')
        .eq('account_id', accountId)
        .order('created_at', { ascending: false });
      if (error) {
        if (isMissingTableError(error)) return [];
        throw error;
      }
      return (data ?? []).map((row) =>
        toSubscriptionRow(row as Record<string, unknown>)
      );
    },

    async listDue(beforeIso) {
      const { data, error } = await db
        .from('subscriptions')
        .select('*')
        .eq('is_active', true)
        .lte('next_renewal_at', beforeIso)
        .order('next_renewal_at', { ascending: true })
        .limit(500);
      if (error) {
        if (isMissingTableError(error)) return [];
        throw error;
      }
      return (data ?? []).map((row) =>
        toSubscriptionRow(row as Record<string, unknown>)
      );
    },

    async create(input) {
      const { data, error } = await db
        .from('subscriptions')
        .insert({ ...input, is_active: true })
        .select()
        .single();
      if (error || !data) {
        throw error ?? new Error('failed to create subscription');
      }
      return toSubscriptionRow(data as Record<string, unknown>);
    },

    async update(id, accountId, patch) {
      const { data, error } = await db
        .from('subscriptions')
        .update({ ...patch, updated_at: new Date().toISOString() })
        .eq('id', id)
        .eq('account_id', accountId)
        .select()
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      return toSubscriptionRow(data as Record<string, unknown>);
    },

    findConversationId(accountId, contactId) {
      return findConversationId(db, accountId, contactId);
    },

    hasPendingRenewalReminder(conversationId) {
      return hasPendingFollowUpOfKind(
        db,
        conversationId,
        'subscription_renewal'
      );
    },

    insertFollowUp(row) {
      return insertSalesFollowUp(db, row);
    },
  };
}
