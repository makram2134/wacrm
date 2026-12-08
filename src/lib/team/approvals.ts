// ============================================================
// Approval workflow (Phase 5, Team & Agent Productivity).
//
// Sensitive actions — refunds, and discounts ABOVE the
// negotiation floor (sales_settings.negotiation_max_discount_pct,
// default 10%) — need an admin decision before they apply.
//
// Flow: an agent files a request (kind + payload + status
// `pending`); an admin approves or rejects it; the sensitive
// code path then calls `checkApproval` and applies the action
// only when an approved request exists for that kind (+ order).
//
// FAIL-OPEN BY DESIGN — the critical guarantee. `checkApproval`
// returns `{ approved, approvalRequestId, failOpen }`. When the
// `approval_requests` table does not exist yet (migration not
// applied) the check reports `failOpen: true` and the caller
// proceeds with TODAY'S behaviour — refunds and discounts work
// exactly as they do now. No call site is changed in this
// feature: the refunds code (src/lib/orders/refunds.ts) and the
// discount code (src/lib/sales/discounts.ts) are untouched, and
// nothing enforces approvals until a call site opts in by
// consulting `checkApproval` and blocking when
// `!approved && !failOpen`. That opt-in is a deliberate,
// separate change for the coordinator — not smuggled in here.
//
// Amount-scoped approval (e.g. "agent may approve refunds up to
// Rs 500") is NOT expressible with the flat role enum; see
// src/lib/team/roles.ts. Until thresholds exist, every refund
// and every above-floor discount needs an admin decision.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import { getT, type TranslateValues } from '@/lib/i18n/translate';
import { translateWithFallback } from '@/lib/orders/tracking';
import { isUuid } from '@/lib/api/v1/pagination';
import { isMissingTableError } from '@/lib/sales/db';

const NAMESPACE = 'Team.approvals';
const t = getT(NAMESPACE);

function tx(key: string, fallback: string, values?: TranslateValues): string {
  return translateWithFallback(t, NAMESPACE, key, fallback, values);
}

export class ApprovalError extends Error {
  readonly status: number;

  constructor(message: string, status = 500) {
    super(message);
    this.name = 'ApprovalError';
    this.status = status;
  }
}

// ============================================================
// Types + pure validation
// ============================================================

export const APPROVAL_KINDS = ['refund', 'discount'] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export function isApprovalKind(value: unknown): value is ApprovalKind {
  return (
    typeof value === 'string' &&
    (APPROVAL_KINDS as readonly string[]).includes(value)
  );
}

export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export function isApprovalStatus(value: unknown): value is ApprovalStatus {
  return (
    typeof value === 'string' &&
    (APPROVAL_STATUSES as readonly string[]).includes(value)
  );
}

/**
 * Payload carried by a request. `order_id` ties the request to one
 * order when the action is order-scoped; a discount request may be
 * order-less (a proposed negotiation percentage). Amounts are Rs.
 */
export interface ApprovalPayload {
  order_id?: string | null;
  amount_rs?: number | null;
  discount_pct?: number | null;
  reason?: string | null;
}

export interface ApprovalRequestRow {
  id: string;
  account_id: string;
  kind: ApprovalKind;
  payload: ApprovalPayload;
  status: ApprovalStatus;
  requested_by: string;
  decided_by: string | null;
  decided_at: string | null;
  created_at: string;
}

export interface CreateApprovalRequestInput {
  accountId: string;
  requestedBy: string;
  kind: ApprovalKind;
  payload: ApprovalPayload;
}

export type ApprovalValidation =
  | { ok: true; kind: ApprovalKind; payload: ApprovalPayload }
  | { ok: false; errors: string[] };

/**
 * Validate a raw request body. Refunds need an order + a positive
 * amount; discounts need a percentage in (0, 100]. Pure — no I/O.
 */
export function validateApprovalRequestInput(
  body: unknown,
): ApprovalValidation {
  const errors: string[] = [];
  if (!body || typeof body !== 'object') {
    return { ok: false, errors: ['Request body must be an object.'] };
  }
  const input = body as Record<string, unknown>;

  if (!isApprovalKind(input.kind)) {
    errors.push('kind must be refund or discount.');
  }
  const payload = input.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    errors.push('payload must be an object.');
    return { ok: false, errors };
  }
  const p = payload as Record<string, unknown>;
  const clean: ApprovalPayload = {};

  if (p.order_id !== undefined && p.order_id !== null) {
    if (typeof p.order_id !== 'string' || !isUuid(p.order_id)) {
      errors.push('payload.order_id must be a UUID.');
    } else {
      clean.order_id = p.order_id;
    }
  }
  if (p.reason !== undefined && p.reason !== null) {
    if (typeof p.reason !== 'string') {
      errors.push('payload.reason must be a string.');
    } else {
      clean.reason = p.reason;
    }
  }

  if (input.kind === 'refund') {
    if (!clean.order_id) {
      errors.push('A refund request needs payload.order_id.');
    }
    if (typeof p.amount_rs !== 'number' || !(p.amount_rs > 0)) {
      errors.push('A refund request needs payload.amount_rs greater than 0.');
    } else {
      clean.amount_rs = p.amount_rs;
    }
  }

  if (input.kind === 'discount') {
    if (
      typeof p.discount_pct !== 'number' ||
      !(p.discount_pct > 0) ||
      p.discount_pct > 100
    ) {
      errors.push(
        'A discount request needs payload.discount_pct between 0 and 100.',
      );
    } else {
      clean.discount_pct = p.discount_pct;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, kind: input.kind as ApprovalKind, payload: clean };
}

/**
 * Does this discount need an approval request? A discount at or
 * below the negotiation floor (sales_settings
 * .negotiation_max_discount_pct, default 10) is already allowed;
 * anything above it needs an admin decision. Pure.
 */
export function discountNeedsApproval(
  discountPct: number,
  maxDiscountPct: number,
): boolean {
  return discountPct > maxDiscountPct;
}

// ============================================================
// Store (Supabase)
// ============================================================

export async function createApprovalRequest(
  db: SupabaseClient,
  input: CreateApprovalRequestInput,
): Promise<ApprovalRequestRow> {
  const { data, error } = await db
    .from('approval_requests')
    .insert({
      account_id: input.accountId,
      kind: input.kind,
      payload: input.payload,
      status: 'pending',
      requested_by: input.requestedBy,
    })
    .select('*')
    .single();

  if (error || !data) {
    throw new ApprovalError(
      tx('createFailed', 'Could not create the approval request.'),
    );
  }
  return data as ApprovalRequestRow;
}

export async function listApprovalRequests(
  db: SupabaseClient,
  accountId: string,
  status?: ApprovalStatus,
): Promise<ApprovalRequestRow[]> {
  let query = db
    .from('approval_requests')
    .select('*')
    .eq('account_id', accountId)
    .order('created_at', { ascending: false });
  if (status) query = query.eq('status', status);

  const { data, error } = await query;
  if (error) {
    // Let the raw missing-table error through: checkApproval
    // translates it into failOpen, and routes translate it into
    // "not available yet" (same pattern as the tickets route).
    if (isMissingTableError(error)) throw error;
    throw new ApprovalError(
      tx('listFailed', 'Could not list approval requests.'),
    );
  }
  return (data ?? []) as ApprovalRequestRow[];
}

export interface DecideApprovalRequestInput {
  accountId: string;
  requestId: string;
  decision: 'approved' | 'rejected';
  decidedBy: string;
}

/**
 * Decide a pending request. Only a `pending` request can be
 * decided — deciding twice, or deciding an already-decided
 * request, is a 409. The caller must already be admin (the route
 * enforces requireRole('admin')); this only guards state.
 */
export async function decideApprovalRequest(
  db: SupabaseClient,
  input: DecideApprovalRequestInput,
): Promise<ApprovalRequestRow> {
  if (!isUuid(input.requestId)) {
    throw new ApprovalError(tx('invalidId', 'Invalid approval request id.'), 400);
  }

  const { data: existing, error: fetchError } = await db
    .from('approval_requests')
    .select('*')
    .eq('id', input.requestId)
    .eq('account_id', input.accountId)
    .maybeSingle();

  if (fetchError) {
    throw new ApprovalError(
      tx('fetchFailed', 'Could not load the approval request.'),
    );
  }
  if (!existing) {
    throw new ApprovalError(
      tx('notFound', 'Approval request not found.'),
      404,
    );
  }

  const row = existing as ApprovalRequestRow;
  if (row.status !== 'pending') {
    throw new ApprovalError(
      tx(
        'alreadyDecided',
        'This request was already decided ({status}).',
        { status: row.status },
      ),
      409,
    );
  }

  const { data, error } = await db
    .from('approval_requests')
    .update({
      status: input.decision,
      decided_by: input.decidedBy,
      decided_at: new Date().toISOString(),
    })
    .eq('id', input.requestId)
    .eq('account_id', input.accountId)
    .select('*')
    .single();

  if (error || !data) {
    throw new ApprovalError(
      tx('decideFailed', 'Could not decide the approval request.'),
    );
  }
  return data as ApprovalRequestRow;
}

// ============================================================
// The hook point — fail-open approval check
// ============================================================

export interface CheckApprovalInput {
  accountId: string;
  kind: ApprovalKind;
  /** When set, only an approval for this order counts. */
  orderId?: string;
}

export interface CheckApprovalResult {
  /** True iff an approved request exists for this kind (+ order). */
  approved: boolean;
  /** Id of the matching approved request, or null. */
  approvalRequestId: string | null;
  /**
   * True ONLY when the check itself could not run (table missing).
   * Callers MUST treat failOpen as "proceed with today's
   * behaviour" — never as approval, never as a block.
   */
  failOpen: boolean;
}

/**
 * Find the newest approved request for a kind, optionally scoped
 * to one order. The order match is done in JS over the payload
 * (PostgREST jsonb filtering would couple the check to one
 * payload shape); the table is small and decision-time only.
 *
 * FAIL-OPEN: a missing `approval_requests` table (migration not
 * applied) returns `{ approved: false, approvalRequestId: null,
 * failOpen: true }` instead of throwing — the sensitive action
 * then behaves exactly as it does today. Any other DB error
 * throws, so a real outage is loud, not silent.
 */
export async function checkApproval(
  db: SupabaseClient,
  input: CheckApprovalInput,
): Promise<CheckApprovalResult> {
  let approved: ApprovalRequestRow[];
  try {
    approved = await listApprovalRequests(db, input.accountId, 'approved');
  } catch (error) {
    if (isMissingTableError(error)) {
      return { approved: false, approvalRequestId: null, failOpen: true };
    }
    throw error;
  }

  const match = approved.find(
    (row) =>
      row.kind === input.kind &&
      (input.orderId === undefined ||
        row.payload.order_id === input.orderId),
  );

  if (!match) {
    return { approved: false, approvalRequestId: null, failOpen: false };
  }
  return { approved: true, approvalRequestId: match.id, failOpen: false };
}
