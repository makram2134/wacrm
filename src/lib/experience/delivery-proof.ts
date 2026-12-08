/**
 * Live delivery proof (Phase 4, feature 11).
 *
 * After an order is delivered, the agent attaches proof to the
 * order record: a screenshot URL (e.g. the courier/delivery
 * screenshot) or a short note (e.g. "left at reception"). Proofs
 * are shown on the Orders page under the delivered order.
 *
 * The proof is a record the agent attaches by hand — nothing
 * here fetches a screenshot from a courier or verifies the URL
 * points at a real delivery.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingTableError } from '@/lib/sales/db';
import { fetchAllPages } from '@/lib/supabase/paged-query';

export type DeliveryProofKind = 'screenshot' | 'note';

export const DELIVERY_PROOF_KINDS: readonly DeliveryProofKind[] = [
  'screenshot',
  'note',
] as const;

export function isDeliveryProofKind(
  value: unknown
): value is DeliveryProofKind {
  return (
    typeof value === 'string' &&
    (DELIVERY_PROOF_KINDS as readonly string[]).includes(value)
  );
}

export const MAX_PROOF_NOTE_LENGTH = 1000;

export interface DeliveryProof {
  id: string;
  account_id: string;
  order_id: string;
  kind: DeliveryProofKind;
  media_url: string | null;
  note: string | null;
  created_at: string;
}

export interface NewDeliveryProofInput {
  order_id: string;
  kind: DeliveryProofKind;
  media_url?: string | null;
  note?: string | null;
}

export type ValidateDeliveryProofInputResult =
  { ok: true; proof: NewDeliveryProofInput } | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Pure validation for a delivery-proof payload. Accepts unknown
 * JSON (what the API route parsed) and returns the typed input or
 * the list of problems. A screenshot needs a URL; a note needs
 * note text.
 */
export function validateDeliveryProofInput(
  body: unknown
): ValidateDeliveryProofInputResult {
  if (!isRecord(body)) {
    return { ok: false, errors: ['delivery proof must be a JSON object'] };
  }

  const errors: string[] = [];

  const orderId = typeof body.order_id === 'string' ? body.order_id.trim() : '';
  if (!orderId) errors.push('order_id is required');

  if (!isDeliveryProofKind(body.kind)) {
    errors.push("kind must be 'screenshot' or 'note'");
  }

  let mediaUrl: string | null = null;
  let note: string | null = null;

  if (body.kind === 'screenshot') {
    mediaUrl = typeof body.media_url === 'string' ? body.media_url.trim() : '';
    if (!mediaUrl) {
      errors.push('media_url is required for a screenshot proof');
    } else if (!/^https?:\/\//i.test(mediaUrl)) {
      errors.push('media_url must start with http:// or https://');
    }
  }

  if (body.kind === 'note') {
    note = typeof body.note === 'string' ? body.note.trim() : '';
    if (!note) {
      errors.push('note is required for a note proof');
    } else if (note.length > MAX_PROOF_NOTE_LENGTH) {
      errors.push(`note must be at most ${MAX_PROOF_NOTE_LENGTH} characters`);
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    proof: {
      order_id: orderId,
      kind: body.kind as DeliveryProofKind,
      media_url: mediaUrl,
      note,
    },
  };
}

/**
 * List the account's delivery proofs, newest first. An optional
 * order_id narrows to one order. A missing table reads as an
 * empty list, never a throw.
 */
export async function listDeliveryProofs(
  db: SupabaseClient,
  accountId: string,
  orderId?: string
): Promise<DeliveryProof[]> {
  try {
    const rows = await fetchAllPages<DeliveryProof>((from, to) => {
      let query = db
        .from('delivery_proofs')
        .select('*')
        .eq('account_id', accountId);
      if (orderId !== undefined) query = query.eq('order_id', orderId);
      return query.order('created_at', { ascending: false }).range(from, to);
    });
    return rows;
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

/** The proofs attached to one order, newest first. */
export async function getProofsForOrder(
  db: SupabaseClient,
  accountId: string,
  orderId: string
): Promise<DeliveryProof[]> {
  return listDeliveryProofs(db, accountId, orderId);
}

/**
 * Attach a proof to an order. The order must exist in the
 * account and be `delivered`; anything else throws an Error
 * whose message the route maps to 404 / 400.
 */
export async function addDeliveryProof(
  db: SupabaseClient,
  accountId: string,
  input: NewDeliveryProofInput
): Promise<DeliveryProof> {
  let order: { status?: string } | null;
  try {
    const { data, error } = await db
      .from('orders')
      .select('status')
      .eq('id', input.order_id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    order = data as { status?: string } | null;
  } catch (err) {
    if (isMissingTableError(err)) {
      throw new Error('orders are not available yet');
    }
    throw err;
  }

  if (!order) throw new Error('order not found');
  if (order.status !== 'delivered') {
    throw new Error('delivery proof can only be attached to delivered orders');
  }

  const { data, error } = await db
    .from('delivery_proofs')
    .insert({
      account_id: accountId,
      order_id: input.order_id,
      kind: input.kind,
      media_url: input.media_url ?? null,
      note: input.note ?? null,
    })
    .select('*')
    .single();
  if (error) throw new Error(error.message);
  return data as DeliveryProof;
}
