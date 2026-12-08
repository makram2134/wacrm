/**
 * Installment plans (Payments & Orders, Phase 2).
 *
 * A plan splits an order's amount due (total_rs - discount_rs -
 * wallet_deducted_rs) into 2–12 payments in whole rupees; any
 * remainder pennies go to the last installment. Due dates step
 * one month apart from the first due date. Pure math lives in
 * `buildInstallmentPlan`; the store interface is what routes use,
 * with a Supabase adapter below (migration 075).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { isMissingTableError } from '@/lib/sales/db';

export const MIN_INSTALLMENTS = 2;
export const MAX_INSTALLMENTS = 12;

export interface InstallmentPlanItem {
  installment_no: number;
  amount_rs: number;
  due_date: string | null;
}

export interface Installment {
  id: string;
  account_id: string;
  order_id: string;
  installment_no: number;
  amount_rs: number;
  due_date: string | null;
  status: 'pending' | 'paid';
  paid_at: string | null;
  created_at: string;
}

function isValidDateString(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime());
}

/** Add `months` to a YYYY-MM-DD date, clamping the day to the target month. */
function addMonths(dateStr: string, months: number): string {
  const [year, month, day] = dateStr.split('-').map(Number);
  const targetMonthIndex = month - 1 + months;
  const targetYear = year + Math.floor(targetMonthIndex / 12);
  const targetMonth = ((targetMonthIndex % 12) + 12) % 12;
  const lastDay = new Date(
    Date.UTC(targetYear, targetMonth + 1, 0)
  ).getUTCDate();
  const targetDay = Math.min(day, lastDay);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${targetYear}-${pad(targetMonth + 1)}-${pad(targetDay)}`;
}

/**
 * Split `amountDueRs` into `count` installments. The first
 * `count - 1` installments are the whole-rupee floor of the
 * split; the last one takes the remainder, so the plan always
 * sums exactly to the amount due. Throws on a bad count
 * (2–12) or a non-positive amount.
 */
export function buildInstallmentPlan(input: {
  amountDueRs: number;
  count: number;
  firstDueDate?: string | null;
}): InstallmentPlanItem[] {
  const { amountDueRs, count } = input;
  if (
    !Number.isInteger(count) ||
    count < MIN_INSTALLMENTS ||
    count > MAX_INSTALLMENTS
  ) {
    throw new Error(
      `installment count must be a whole number from ${MIN_INSTALLMENTS} to ${MAX_INSTALLMENTS}`
    );
  }
  if (
    typeof amountDueRs !== 'number' ||
    !Number.isFinite(amountDueRs) ||
    amountDueRs <= 0
  ) {
    throw new Error('amount due must be greater than 0');
  }
  const firstDueDate = input.firstDueDate ?? null;
  if (firstDueDate !== null && !isValidDateString(firstDueDate)) {
    throw new Error('first due date must be a YYYY-MM-DD date');
  }

  const base = Math.floor(amountDueRs / count);
  const items: InstallmentPlanItem[] = [];
  for (let i = 1; i <= count; i += 1) {
    const amountRs = i === count ? amountDueRs - base * (count - 1) : base;
    items.push({
      installment_no: i,
      amount_rs: amountRs,
      due_date: firstDueDate === null ? null : addMonths(firstDueDate, i - 1),
    });
  }
  return items;
}

export interface InstallmentsStore {
  /** The order's plan, in installment order; [] when none exists. */
  listForOrder(accountId: string, orderId: string): Promise<Installment[]>;
  /** Insert a plan built by `buildInstallmentPlan`. */
  createPlan(
    accountId: string,
    orderId: string,
    items: InstallmentPlanItem[]
  ): Promise<Installment[]>;
  /**
   * Mark one installment paid (pending -> paid only). Returns the
   * updated row, or null when the installment is missing or
   * already paid.
   */
  markPaid(
    accountId: string,
    installmentId: string
  ): Promise<Installment | null>;
}

export function createSupabaseInstallmentsStore(
  db: SupabaseClient
): InstallmentsStore {
  return {
    async listForOrder(accountId, orderId) {
      const { data, error } = await db
        .from('installments')
        .select('*')
        .eq('account_id', accountId)
        .eq('order_id', orderId)
        .order('installment_no', { ascending: true });
      if (error) {
        if (isMissingTableError(error)) return [];
        throw error;
      }
      return (data ?? []) as Installment[];
    },

    async createPlan(accountId, orderId, items) {
      const rows = items.map((item) => ({
        account_id: accountId,
        order_id: orderId,
        installment_no: item.installment_no,
        amount_rs: item.amount_rs,
        due_date: item.due_date,
        status: 'pending',
      }));
      const { data, error } = await db
        .from('installments')
        .insert(rows)
        .select('*')
        .order('installment_no', { ascending: true });
      if (error) throw error;
      return (data ?? []) as Installment[];
    },

    async markPaid(accountId, installmentId) {
      const { data, error } = await db
        .from('installments')
        .update({ status: 'paid', paid_at: new Date().toISOString() })
        .eq('id', installmentId)
        .eq('account_id', accountId)
        .eq('status', 'pending')
        .select('*')
        .maybeSingle();
      if (error) {
        if (isMissingTableError(error)) return null;
        throw error;
      }
      return (data ?? null) as Installment | null;
    },
  };
}
