/**
 * Refunds (Phase 2, feature 7).
 *
 * RECORD-KEEPING ONLY — there is no payment rail behind this. An
 * approved refund means an agent will send the money back manually
 * (JazzCash / Easypaisa) and record it here; approving moves no
 * money. The API response says so in its `note` field.
 *
 * Rules (validated pure, tested in refunds.test.ts):
 *   - amount_rs > 0 and <= amount due on the order
 *     (total_rs - discount_rs - wallet_deducted_rs)
 *   - reason is optional free text
 *   - only one 'requested' refund per order at a time
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { getT, type TranslateValues } from '@/lib/i18n/translate'
import { isMissingTableError } from '@/lib/sales/db'
import { orderAmountDue, translateWithFallback } from './tracking'

const NAMESPACE = 'Payments.refunds'
const t = getT(NAMESPACE)

function tx(key: string, fallback: string, values?: TranslateValues): string {
  return translateWithFallback(t, NAMESPACE, key, fallback, values)
}

/**
 * Shown on every refund API response. Approving a refund does NOT
 * move money — the agent sends it manually.
 */
export const REFUND_MANUAL_NOTE = tx(
  'note',
  'Record-keeping only — send the refund manually; no payment rail is connected.'
)

export type RefundStatus = 'requested' | 'approved' | 'rejected'

export interface RefundRow {
  id: string
  account_id: string
  order_id: string
  contact_id: string
  amount_rs: number
  reason: string | null
  status: RefundStatus
  requested_at: string
  decided_at: string | null
  decided_by: string | null
  created_at: string
}

export interface CreateRefundInput {
  accountId: string
  orderId: string
  contactId: string
  amountRs: number
  reason?: string | null
}

export interface RefundsStore {
  createRefund(input: CreateRefundInput): Promise<RefundRow>
  listRefundsForOrder(orderId: string): Promise<RefundRow[]>
  decideRefund(
    refundId: string,
    status: 'approved' | 'rejected',
    decidedBy: string
  ): Promise<RefundRow>
}

// ------------------------------------------------------------
// Pure validation
// ------------------------------------------------------------

export interface RefundValidationInput {
  amountRs: number
  /** Amount still owed on the order (total - discount - wallet). */
  amountDueRs: number
  /** True when the order already has a 'requested' refund open. */
  hasOpenRefund: boolean
  reason?: string | null
}

/**
 * Validate a refund request. Returns the (translated) error message
 * or null when the request is valid. Pure — no I/O, fully tested.
 */
export function validateRefundRequest(
  input: RefundValidationInput
): string | null {
  if (typeof input.amountRs !== 'number' || !Number.isFinite(input.amountRs)) {
    return tx('error.invalidAmount', 'A valid refund amount is required.')
  }
  if (input.amountRs <= 0) {
    return tx(
      'error.amountPositive',
      'Refund amount must be greater than Rs 0.'
    )
  }
  if (input.amountRs > input.amountDueRs) {
    return tx(
      'error.amountExceedsDue',
      'Refund amount cannot exceed the amount due (Rs {amountDue}).',
      { amountDue: input.amountDueRs }
    )
  }
  if (input.hasOpenRefund) {
    return tx(
      'error.alreadyRequested',
      'A refund is already requested for this order — decide it before requesting another.'
    )
  }
  return null
}

// ------------------------------------------------------------
// Supabase store
// ------------------------------------------------------------

/**
 * Supabase-backed refunds store. `createRefund` re-reads the order
 * (scoped to the account) so the amount-due check can never be
 * bypassed by a caller that passes its own numbers, and checks for
 * an already-open refund before inserting. Reads tolerate a missing
 * refunds table (migration 075 not applied yet) by returning [].
 */
export function createSupabaseRefundsStore(db: SupabaseClient): RefundsStore {
  return {
    async createRefund(input: CreateRefundInput): Promise<RefundRow> {
      const { data: order, error: orderError } = await db
        .from('orders')
        .select('id, total_rs, discount_rs, wallet_deducted_rs')
        .eq('id', input.orderId)
        .eq('account_id', input.accountId)
        .maybeSingle()
      if (orderError || !order) {
        throw new Error(tx('error.orderNotFound', 'Order not found.'))
      }

      const { data: open, error: openError } = await db
        .from('refunds')
        .select('id')
        .eq('order_id', input.orderId)
        .eq('status', 'requested')
      if (openError) {
        if (isMissingTableError(openError)) {
          throw new Error(
            tx(
              'error.tableMissing',
              'Refunds are not set up yet — ask an admin to apply migration 075.'
            )
          )
        }
        throw openError
      }

      const amountDue = orderAmountDue({
        total_rs: Number(order.total_rs ?? 0),
        discount_rs: Number(order.discount_rs ?? 0),
        wallet_deducted_rs:
          order.wallet_deducted_rs == null
            ? null
            : Number(order.wallet_deducted_rs),
      })
      const validationError = validateRefundRequest({
        amountRs: input.amountRs,
        amountDueRs: amountDue,
        hasOpenRefund: (open ?? []).length > 0,
        reason: input.reason ?? null,
      })
      if (validationError) throw new Error(validationError)

      const { data: inserted, error: insertError } = await db
        .from('refunds')
        .insert({
          account_id: input.accountId,
          order_id: input.orderId,
          contact_id: input.contactId,
          amount_rs: input.amountRs,
          reason: input.reason?.trim() ? input.reason.trim() : null,
          status: 'requested',
        })
        .select()
        .single()
      if (insertError || !inserted) {
        if (isMissingTableError(insertError)) {
          throw new Error(
            tx(
              'error.tableMissing',
              'Refunds are not set up yet — ask an admin to apply migration 075.'
            )
          )
        }
        throw insertError ?? new Error('failed to create refund')
      }
      return inserted as RefundRow
    },

    async listRefundsForOrder(orderId: string): Promise<RefundRow[]> {
      const { data, error } = await db
        .from('refunds')
        .select('*')
        .eq('order_id', orderId)
        .order('created_at', { ascending: false })
      if (error) {
        // Migration 075 not applied yet — no refunds exist.
        if (isMissingTableError(error)) return []
        throw error
      }
      return (data ?? []) as RefundRow[]
    },

    async decideRefund(
      refundId: string,
      status: 'approved' | 'rejected',
      decidedBy: string
    ): Promise<RefundRow> {
      if (status !== 'approved' && status !== 'rejected') {
        throw new Error(
          tx('error.invalidStatus', 'Status must be approved or rejected.')
        )
      }
      const { data, error } = await db
        .from('refunds')
        .update({
          status,
          decided_at: new Date().toISOString(),
          decided_by: decidedBy,
        })
        .eq('id', refundId)
        .select()
        .single()
      if (error || !data) {
        throw (
          error ?? new Error(tx('error.refundNotFound', 'Refund not found.'))
        )
      }
      return data as RefundRow
    },
  }
}
