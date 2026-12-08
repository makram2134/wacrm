/**
 * Customer wallet (Payments & Orders, Phase 2).
 *
 * Store credit per contact: `wallet_balances` holds the current
 * balance, `wallet_transactions` is the append-only ledger
 * (migration 075). Pure math lives in `applyWalletToOrder`; the
 * store interface is what routes use, with a Supabase adapter
 * below. Reads tolerate a missing table (migration 075 not
 * applied yet) — balance 0 / no transactions, never a throw.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { isMissingTableError } from '@/lib/sales/db';

export type WalletTransactionType = 'topup' | 'deduction' | 'adjustment';

export interface WalletTransaction {
  id: string;
  account_id: string;
  contact_id: string;
  type: WalletTransactionType;
  amount_rs: number;
  order_id: string | null;
  note: string | null;
  created_at: string;
}

/**
 * Pure wallet math for an order: deduct as much of the amount
 * due as the balance covers, never more than either. Negative
 * inputs are treated as zero — a balance or a due amount can
 * never be negative here.
 */
export function applyWalletToOrder(input: {
  balanceRs: number;
  amountDueRs: number;
}): { deductRs: number; remainingDueRs: number } {
  const balance = Math.max(0, input.balanceRs);
  const due = Math.max(0, input.amountDueRs);
  const deductRs = Math.min(balance, due);
  return { deductRs, remainingDueRs: due - deductRs };
}

export interface WalletStore {
  /** Current balance; 0 when no row exists (or the table is missing). */
  getBalance(accountId: string, contactId: string): Promise<number>;
  /** Add credit. `amountRs` must be > 0. Returns the new balance. */
  topUp(
    accountId: string,
    contactId: string,
    amountRs: number,
    note?: string | null
  ): Promise<number>;
  /**
   * Spend credit against an order. `amountRs` must be > 0 and
   * must not exceed the current balance. Returns the new balance.
   */
  deduct(
    accountId: string,
    contactId: string,
    amountRs: number,
    orderId?: string | null,
    note?: string | null
  ): Promise<number>;
  /**
   * Set the balance to an absolute value. `targetBalanceRs` must
   * be >= 0. The difference is recorded as one 'adjustment'
   * transaction (no row is written when the balance is already
   * the target). Returns the new balance.
   */
  adjust(
    accountId: string,
    contactId: string,
    targetBalanceRs: number,
    note?: string | null
  ): Promise<number>;
  /** Ledger rows for the contact, newest first. */
  listTransactions(
    accountId: string,
    contactId: string
  ): Promise<WalletTransaction[]>;
}

function assertPositiveAmount(amountRs: number, what: string): void {
  if (
    typeof amountRs !== 'number' ||
    !Number.isFinite(amountRs) ||
    amountRs <= 0
  ) {
    throw new Error(`${what} must be greater than 0`);
  }
}

function assertNonNegativeAmount(amountRs: number, what: string): void {
  if (
    typeof amountRs !== 'number' ||
    !Number.isFinite(amountRs) ||
    amountRs < 0
  ) {
    throw new Error(`${what} must be 0 or greater`);
  }
}

export function createSupabaseWalletStore(db: SupabaseClient): WalletStore {
  async function readBalance(
    accountId: string,
    contactId: string
  ): Promise<number> {
    const { data, error } = await db
      .from('wallet_balances')
      .select('balance_rs')
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .maybeSingle();
    if (error) {
      if (isMissingTableError(error)) return 0;
      throw error;
    }
    if (!data) return 0;
    return Number((data as { balance_rs: number | string }).balance_rs);
  }

  async function writeBalance(
    accountId: string,
    contactId: string,
    balanceRs: number
  ): Promise<void> {
    const { error } = await db.from('wallet_balances').upsert(
      {
        account_id: accountId,
        contact_id: contactId,
        balance_rs: balanceRs,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'account_id,contact_id' }
    );
    if (error) throw error;
  }

  async function insertTransaction(input: {
    accountId: string;
    contactId: string;
    type: WalletTransactionType;
    amountRs: number;
    orderId?: string | null;
    note?: string | null;
  }): Promise<void> {
    const { error } = await db.from('wallet_transactions').insert({
      account_id: input.accountId,
      contact_id: input.contactId,
      type: input.type,
      amount_rs: input.amountRs,
      order_id: input.orderId ?? null,
      note: input.note ?? null,
    });
    if (error) throw error;
  }

  return {
    getBalance: readBalance,

    async topUp(accountId, contactId, amountRs, note) {
      assertPositiveAmount(amountRs, 'top-up amount');
      const current = await readBalance(accountId, contactId);
      const next = current + amountRs;
      await insertTransaction({
        accountId,
        contactId,
        type: 'topup',
        amountRs,
        note,
      });
      await writeBalance(accountId, contactId, next);
      return next;
    },

    async deduct(accountId, contactId, amountRs, orderId, note) {
      assertPositiveAmount(amountRs, 'deduction amount');
      const current = await readBalance(accountId, contactId);
      if (amountRs > current) {
        throw new Error(
          `insufficient wallet balance: ${current} available, ${amountRs} requested`
        );
      }
      const next = current - amountRs;
      // NOTE: read-then-write race — the balance is read, then
      // the ledger row is inserted and the balance updated in two
      // separate calls with no row locking, so two concurrent
      // deductions can both see the same balance and overspend it.
      // Known limitation; a single-writer (or RPC with
      // SELECT ... FOR UPDATE) is needed to close it.
      await insertTransaction({
        accountId,
        contactId,
        type: 'deduction',
        amountRs,
        orderId: orderId ?? null,
        note,
      });
      await writeBalance(accountId, contactId, next);
      return next;
    },

    async adjust(accountId, contactId, targetBalanceRs, note) {
      assertNonNegativeAmount(targetBalanceRs, 'adjusted balance');
      const current = await readBalance(accountId, contactId);
      const delta = targetBalanceRs - current;
      if (delta !== 0) {
        await insertTransaction({
          accountId,
          contactId,
          type: 'adjustment',
          amountRs: Math.abs(delta),
          note,
        });
        await writeBalance(accountId, contactId, targetBalanceRs);
      }
      return targetBalanceRs;
    },

    async listTransactions(accountId, contactId) {
      const { data, error } = await db
        .from('wallet_transactions')
        .select('*')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .order('created_at', { ascending: false });
      if (error) {
        if (isMissingTableError(error)) return [];
        throw error;
      }
      return (data ?? []) as WalletTransaction[];
    },
  };
}
