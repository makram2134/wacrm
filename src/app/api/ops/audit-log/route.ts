import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { listAuditLog } from '@/lib/ops/audit-log';

/**
 * GET /api/ops/audit-log — newest-first admin-action audit
 * entries for the account. Agent+.
 *
 * Query params: ?limit= (default 50, max 100), ?before=
 * (ISO timestamp cursor for paging older entries).
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const params = new URL(request.url).searchParams;

    const limitParam = params.get('limit');
    const limit =
      limitParam !== null && /^\d+$/.test(limitParam)
        ? Number(limitParam)
        : undefined;
    if (limitParam !== null && limit === undefined) {
      return NextResponse.json(
        { error: 'limit must be a whole number' },
        { status: 400 }
      );
    }

    const beforeParam = params.get('before');
    if (beforeParam !== null && Number.isNaN(Date.parse(beforeParam))) {
      return NextResponse.json(
        { error: 'before must be an ISO timestamp' },
        { status: 400 }
      );
    }

    const entries = await listAuditLog(supabase, accountId, {
      limit,
      before: beforeParam ?? undefined,
    });
    return NextResponse.json({ entries });
  } catch (error) {
    return toErrorResponse(error);
  }
}
