// ============================================================
// /api/team/approvals
//
// GET   — list approval requests (?status=pending|approved|
//         rejected), newest first. Agent+.
//         With ?check=1&kind=refund|discount[&order_id=...] it
//         instead answers the fail-open hook-point check:
//         { approved, approval_request_id, fail_open }. A missing
//         table reports fail_open: true — the caller then proceeds
//         with today's behaviour.
// POST  — file a new approval request. Agent+.
//         Body: { kind, payload } (validated in
//         src/lib/team/approvals.ts).
// PATCH — decide a request. Admin+ only.
//         Body: { id, decision: 'approved' | 'rejected' }.
//
// NOTHING is enforced by this route alone: refunds
// (src/lib/orders/refunds.ts) and discounts
// (src/lib/sales/discounts.ts) are untouched, and behave exactly
// as today until a call site opts in by consulting the check
// endpoint and blocking when !approved && !failOpen.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  ApprovalError,
  checkApproval,
  createApprovalRequest,
  decideApprovalRequest,
  isApprovalKind,
  isApprovalStatus,
  listApprovalRequests,
  validateApprovalRequestInput,
} from '@/lib/team/approvals';
import { isUuid } from '@/lib/api/v1/pagination';
import { isMissingTableError } from '@/lib/sales/db';

const NOT_AVAILABLE = 'Approval requests are not available yet.';

function approvalErrorToResponse(error: unknown): NextResponse | null {
  if (error instanceof ApprovalError) {
    return NextResponse.json(
      { error: error.message },
      { status: error.status },
    );
  }
  if (isMissingTableError(error)) {
    return NextResponse.json({ error: NOT_AVAILABLE }, { status: 500 });
  }
  return null;
}

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('agent');
    const params = new URL(request.url).searchParams;

    // Hook-point check mode.
    if (params.get('check') === '1') {
      const kindParam = params.get('kind');
      if (!isApprovalKind(kindParam)) {
        return NextResponse.json(
          { error: 'kind must be refund or discount.' },
          { status: 400 },
        );
      }
      const orderId = params.get('order_id');
      if (orderId !== null && !isUuid(orderId)) {
        return NextResponse.json(
          { error: 'order_id must be a UUID.' },
          { status: 400 },
        );
      }
      const result = await checkApproval(ctx.supabase, {
        accountId: ctx.accountId,
        kind: kindParam,
        orderId: orderId ?? undefined,
      });
      return NextResponse.json({
        approved: result.approved,
        approval_request_id: result.approvalRequestId,
        fail_open: result.failOpen,
      });
    }

    const statusParam = params.get('status');
    const status =
      statusParam !== null && isApprovalStatus(statusParam)
        ? statusParam
        : undefined;
    if (statusParam !== null && status === undefined) {
      return NextResponse.json(
        { error: 'status must be pending, approved or rejected.' },
        { status: 400 },
      );
    }

    const requests = await listApprovalRequests(ctx.supabase, ctx.accountId, status);
    return NextResponse.json({ requests });
  } catch (error) {
    return approvalErrorToResponse(error) ?? toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');

    const body = await request.json().catch(() => null);
    const validated = validateApprovalRequestInput(body);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 },
      );
    }

    const created = await createApprovalRequest(ctx.supabase, {
      accountId: ctx.accountId,
      requestedBy: ctx.userId,
      kind: validated.kind,
      payload: validated.payload,
    });
    return NextResponse.json({ request: created }, { status: 201 });
  } catch (error) {
    return approvalErrorToResponse(error) ?? toErrorResponse(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const ctx = await requireRole('admin');

    const body = (await request.json().catch(() => null)) as {
      id?: unknown;
      decision?: unknown;
    } | null;

    if (typeof body?.id !== 'string' || body.id.length === 0) {
      return NextResponse.json({ error: 'id is required.' }, { status: 400 });
    }
    if (body?.decision !== 'approved' && body?.decision !== 'rejected') {
      return NextResponse.json(
        { error: "decision must be 'approved' or 'rejected'." },
        { status: 400 },
      );
    }

    const decided = await decideApprovalRequest(ctx.supabase, {
      accountId: ctx.accountId,
      requestId: body.id,
      decision: body.decision,
      decidedBy: ctx.userId,
    });
    return NextResponse.json({ request: decided });
  } catch (error) {
    return approvalErrorToResponse(error) ?? toErrorResponse(error);
  }
}
