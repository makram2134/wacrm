/**
 * Payment alerts (Phase 2) — rows the payment-proof checks raise
 * when an incoming screenshot looks wrong (duplicate, wrong
 * amount, wrong sender, suspected fake).
 *
 * Reads tolerate a missing `payment_alerts` table (migration not
 * applied yet) and return no alerts instead of failing — the
 * orders page hides its alerts section in that case.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { isMissingTableError } from '@/lib/sales/db';

export type PaymentAlertType =
  | 'duplicate_screenshot'
  | 'amount_mismatch'
  | 'sender_mismatch'
  | 'fake_screenshot_suspect';

export type PaymentAlertStatus = 'open' | 'resolved' | 'dismissed';

export interface PaymentAlert {
  id: string;
  account_id: string;
  order_id: string | null;
  message_id: string | null;
  alert_type: PaymentAlertType;
  detail: string | null;
  status: PaymentAlertStatus;
  created_at: string;
}

export type AlertResolution = 'resolved' | 'dismissed';

export interface PaymentAlertsStore {
  /** Open alerts for the account, newest first. */
  listOpenAlerts(accountId: string): Promise<PaymentAlert[]>;
  /** Mark one alert resolved or dismissed; null when it does not exist. */
  resolveAlert(
    alertId: string,
    status: AlertResolution
  ): Promise<PaymentAlert | null>;
}

export function createSupabasePaymentAlertsStore(
  admin: SupabaseClient
): PaymentAlertsStore {
  return {
    async listOpenAlerts(accountId: string): Promise<PaymentAlert[]> {
      try {
        const { data, error } = await admin
          .from('payment_alerts')
          .select('*')
          .eq('account_id', accountId)
          .eq('status', 'open')
          .order('created_at', { ascending: false });
        if (error) {
          if (isMissingTableError(error)) return [];
          throw error;
        }
        return (data ?? []) as PaymentAlert[];
      } catch (error) {
        if (isMissingTableError(error)) return [];
        throw error;
      }
    },

    async resolveAlert(
      alertId: string,
      status: AlertResolution
    ): Promise<PaymentAlert | null> {
      const { data, error } = await admin
        .from('payment_alerts')
        .update({ status })
        .eq('id', alertId)
        .select()
        .maybeSingle();
      if (error) throw error;
      return (data ?? null) as PaymentAlert | null;
    },
  };
}
