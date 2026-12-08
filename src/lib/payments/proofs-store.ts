/**
 * Payment-proofs store (Phase 2, feature 5) — Supabase adapter for
 * migration 075's `payment_proofs` / `payment_alerts` tables.
 *
 * Reads tolerate a missing table (`isMissingTableError` → empty /
 * null) and never throw, so the webhook keeps working before the
 * migration is applied. Writes return null on a missing table
 * (fail-open: nothing is recorded yet) and throw on any other error
 * so the caller can log it.
 */
import { isMissingTableError } from '../sales/db';

export type PaymentProofClassification = 'payment_proof' | 'other' | 'unknown';
export type VisionStatus = 'pending' | 'done' | 'unavailable' | 'failed';
export type PaymentAlertType =
  | 'duplicate_screenshot'
  | 'amount_mismatch'
  | 'sender_mismatch'
  | 'fake_screenshot_suspect';

export interface PaymentProof {
  id: string;
  account_id: string;
  order_id: string | null;
  message_id: string | null;
  conversation_id: string;
  contact_id: string;
  classification: PaymentProofClassification;
  amount_rs: number | null;
  sender_number: string | null;
  sender_name: string | null;
  image_sha256: string | null;
  image_bytes: number | null;
  vision_status: VisionStatus;
  vision_error: string | null;
  matched: boolean;
  created_at: string;
}

export interface PaymentProofInput {
  account_id: string;
  order_id: string | null;
  message_id: string;
  conversation_id: string;
  contact_id: string;
  classification: PaymentProofClassification;
  amount_rs: number | null;
  sender_number: string | null;
  sender_name: string | null;
  image_sha256: string | null;
  image_bytes: number | null;
  vision_status: VisionStatus;
  vision_error: string | null;
  matched: boolean;
}

export interface PaymentAlert {
  id: string;
  account_id: string;
  order_id: string | null;
  message_id: string | null;
  alert_type: PaymentAlertType;
  detail: string | null;
  status: string;
  created_at: string;
}

export interface PaymentAlertInput {
  account_id: string;
  order_id: string | null;
  message_id: string | null;
  alert_type: PaymentAlertType;
  detail: string;
}

/** Prior proofs sharing one image hash (for the duplicate check). */
export interface PriorProof {
  order_id: string | null;
  message_id: string | null;
}

export interface PaymentProofsStore {
  /** Insert or update the proof row for a message (message_id is UNIQUE). */
  upsertProof(input: PaymentProofInput): Promise<PaymentProof | null>;
  findProofByMessageId(messageId: string): Promise<PaymentProof | null>;
  /** Prior proofs with this image hash, in this account. */
  findProofsByImageHash(
    accountId: string,
    sha256: string | null
  ): Promise<PriorProof[]>;
  insertAlert(input: PaymentAlertInput): Promise<PaymentAlert | null>;
  listOpenAlerts(accountId: string): Promise<PaymentAlert[]>;
}

/**
 * Supabase adapter. `admin` is the webhook's service-role client
 * (same pattern as `createSupabaseOrdersWebhookStore`).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SupabaseAdminClient = any;

export function createSupabasePaymentProofsStore(
  admin: SupabaseAdminClient
): PaymentProofsStore {
  return {
    async upsertProof(input) {
      const { data, error } = await admin
        .from('payment_proofs')
        .upsert(input, { onConflict: 'message_id' })
        .select('*')
        .single();
      if (error) {
        if (isMissingTableError(error)) return null;
        throw new Error(error.message);
      }
      return (data as PaymentProof) ?? null;
    },

    async findProofByMessageId(messageId) {
      const { data, error } = await admin
        .from('payment_proofs')
        .select('*')
        .eq('message_id', messageId)
        .maybeSingle();
      if (error || !data) return null;
      return data as PaymentProof;
    },

    async findProofsByImageHash(accountId, sha256) {
      if (!sha256) return [];
      const { data, error } = await admin
        .from('payment_proofs')
        .select('order_id, message_id')
        .eq('account_id', accountId)
        .eq('image_sha256', sha256);
      if (error || !data) return [];
      return data as PriorProof[];
    },

    async insertAlert(input) {
      const { data, error } = await admin
        .from('payment_alerts')
        .insert(input)
        .select('*')
        .single();
      if (error) {
        if (isMissingTableError(error)) return null;
        throw new Error(error.message);
      }
      return (data as PaymentAlert) ?? null;
    },

    async listOpenAlerts(accountId) {
      const { data, error } = await admin
        .from('payment_alerts')
        .select('*')
        .eq('account_id', accountId)
        .eq('status', 'open')
        .order('created_at', { ascending: false });
      if (error || !data) return [];
      return data as PaymentAlert[];
    },
  };
}
