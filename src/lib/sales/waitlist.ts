/**
 * Waitlist (Payments & Orders, Phase 2, feature 14).
 *
 * Customers waiting for an unavailable service. One 'waiting'
 * row per (account, service, contact) — enforced by a partial
 * unique index, so a customer can re-join after being notified
 * (their old row is 'notified', not 'waiting'). When the admin
 * marks a service available, every waiting contact gets a
 * 'waitlist_available' follow-up and their row flips to
 * 'notified'. The follow-up is the notification — nothing is
 * auto-sent, and no order is created.
 *
 * The service is NOT validated against the store price list: a
 * waitlisted service is by definition unavailable, and may not
 * be listed at all.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { isMissingTableError } from './db';
import {
  findConversationId,
  formatTemplate,
  insertSalesFollowUp,
  type SalesFollowUpInsert,
} from './store-helpers';

/** User-visible strings — keys live in .phase2-i18n/worker-d.json. */
export const WAITLIST_STRINGS = {
  'sales.waitlist.available':
    'Good news! {service} is back. You are on the waitlist — reply here to order before it runs out again!',
  'sales.waitlist.notFound': 'waitlist entry not found',
  'sales.waitlist.unavailable': 'waitlist is not available yet',
  'sales.waitlist.serviceRequired': 'service_name is required',
  'sales.waitlist.contactRequired': 'contact_id is required',
} as const;

export type WaitlistStatus = 'waiting' | 'notified' | 'cancelled';

export interface WaitlistRow {
  id: string;
  account_id: string;
  service_name: string;
  contact_id: string;
  status: WaitlistStatus;
  created_at: string;
  notified_at: string | null;
}

/** Pure: the "service is back" message. */
export function buildWaitlistAvailableText(serviceName: string): string {
  return formatTemplate(WAITLIST_STRINGS['sales.waitlist.available'], {
    service: serviceName,
  });
}

export interface WaitlistStore {
  /**
   * Upsert to 'waiting'. The partial unique index guards
   * duplicates — a second join while already waiting returns
   * the existing row with alreadyWaiting true, never a crash.
   */
  join(
    accountId: string,
    serviceName: string,
    contactId: string
  ): Promise<{ row: WaitlistRow; alreadyWaiting: boolean }>;
  listByService(
    accountId: string,
    serviceName?: string
  ): Promise<WaitlistRow[]>;
  get(id: string, accountId: string): Promise<WaitlistRow | null>;
  listWaiting(accountId: string, serviceName: string): Promise<WaitlistRow[]>;
  markNotified(
    id: string,
    accountId: string,
    notifiedAt: string
  ): Promise<void>;
  cancel(id: string, accountId: string): Promise<WaitlistRow | null>;
  findConversationId(
    accountId: string,
    contactId: string
  ): Promise<string | null>;
  insertFollowUp(row: SalesFollowUpInsert): Promise<{ id: string } | null>;
}

/**
 * Join the waitlist (pure over the store): a fresh 'waiting'
 * row, or the existing one when the contact is already waiting
 * for this service.
 */
export async function joinWaitlist(
  store: WaitlistStore,
  args: { accountId: string; serviceName: string; contactId: string }
): Promise<{ row: WaitlistRow; alreadyWaiting: boolean }> {
  return store.join(args.accountId, args.serviceName, args.contactId);
}

export interface MarkAvailableSummary {
  notified: number;
  skipped: number;
  total: number;
}

/**
 * Mark a service available (pure over the store): for each
 * 'waiting' contact, insert a 'waitlist_available' follow-up
 * (due now) and flip the row to 'notified' with notified_at.
 * Contacts without a conversation, or whose follow-up insert
 * lost a race, are counted as skipped and stay 'waiting' so a
 * later run can still reach them.
 */
export async function markAvailable(
  store: WaitlistStore,
  args: { accountId: string; serviceName: string; now?: Date }
): Promise<MarkAvailableSummary> {
  const now = args.now ?? new Date();
  const waiting = await store.listWaiting(args.accountId, args.serviceName);
  const summary: MarkAvailableSummary = {
    notified: 0,
    skipped: 0,
    total: waiting.length,
  };
  for (const row of waiting) {
    const conversationId = await store.findConversationId(
      args.accountId,
      row.contact_id
    );
    if (!conversationId) {
      summary.skipped += 1;
      continue;
    }
    const inserted = await store.insertFollowUp({
      account_id: args.accountId,
      conversation_id: conversationId,
      contact_id: row.contact_id,
      service_name: args.serviceName,
      kind: 'waitlist_available',
      message_text: buildWaitlistAvailableText(args.serviceName),
      scheduled_for: now.toISOString(),
    });
    if (!inserted) {
      summary.skipped += 1;
      continue;
    }
    await store.markNotified(row.id, args.accountId, now.toISOString());
    summary.notified += 1;
  }
  return summary;
}

// --- Supabase adapter -------------------------------------------

function toWaitlistRow(row: Record<string, unknown>): WaitlistRow {
  return {
    id: row.id as string,
    account_id: row.account_id as string,
    service_name: row.service_name as string,
    contact_id: row.contact_id as string,
    status: row.status as WaitlistStatus,
    created_at: row.created_at as string,
    notified_at: (row.notified_at as string | null) ?? null,
  };
}

/**
 * Supabase implementation of WaitlistStore. Reads tolerate a
 * missing table (migration 075 not applied yet) and return
 * [] / null; writes throw so the route can answer 500.
 */
export function createWaitlistStore(db: SupabaseClient): WaitlistStore {
  return {
    async join(accountId, serviceName, contactId) {
      const { data, error } = await db
        .from('waitlist')
        .insert({
          account_id: accountId,
          service_name: serviceName,
          contact_id: contactId,
          status: 'waiting',
        })
        .select()
        .single();
      if (!error && data) {
        return {
          row: toWaitlistRow(data as Record<string, unknown>),
          alreadyWaiting: false,
        };
      }
      if ((error as { code?: string } | null)?.code === '23505') {
        // The partial unique index: already waiting for this service.
        const existing = await db
          .from('waitlist')
          .select('*')
          .eq('account_id', accountId)
          .eq('service_name', serviceName)
          .eq('contact_id', contactId)
          .eq('status', 'waiting')
          .maybeSingle();
        if (!existing.error && existing.data) {
          return {
            row: toWaitlistRow(existing.data as Record<string, unknown>),
            alreadyWaiting: true,
          };
        }
      }
      throw error ?? new Error('failed to join waitlist');
    },

    async listByService(accountId, serviceName) {
      let query = db
        .from('waitlist')
        .select('*')
        .eq('account_id', accountId)
        .order('created_at', { ascending: false });
      if (serviceName) query = query.eq('service_name', serviceName);
      const { data, error } = await query;
      if (error) {
        if (isMissingTableError(error)) return [];
        throw error;
      }
      return (data ?? []).map((row) =>
        toWaitlistRow(row as Record<string, unknown>)
      );
    },

    async get(id, accountId) {
      const { data, error } = await db
        .from('waitlist')
        .select('*')
        .eq('id', id)
        .eq('account_id', accountId)
        .maybeSingle();
      if (error) {
        if (isMissingTableError(error)) return null;
        throw error;
      }
      if (!data) return null;
      return toWaitlistRow(data as Record<string, unknown>);
    },

    async listWaiting(accountId, serviceName) {
      const { data, error } = await db
        .from('waitlist')
        .select('*')
        .eq('account_id', accountId)
        .eq('service_name', serviceName)
        .eq('status', 'waiting')
        .order('created_at', { ascending: true });
      if (error) {
        if (isMissingTableError(error)) return [];
        throw error;
      }
      return (data ?? []).map((row) =>
        toWaitlistRow(row as Record<string, unknown>)
      );
    },

    async markNotified(id, accountId, notifiedAt) {
      const { error } = await db
        .from('waitlist')
        .update({ status: 'notified', notified_at: notifiedAt })
        .eq('id', id)
        .eq('account_id', accountId);
      if (error) throw error;
    },

    async cancel(id, accountId) {
      const { data, error } = await db
        .from('waitlist')
        .update({ status: 'cancelled' })
        .eq('id', id)
        .eq('account_id', accountId)
        .select()
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      return toWaitlistRow(data as Record<string, unknown>);
    },

    findConversationId(accountId, contactId) {
      return findConversationId(db, accountId, contactId);
    },

    insertFollowUp(row) {
      return insertSalesFollowUp(db, row);
    },
  };
}
