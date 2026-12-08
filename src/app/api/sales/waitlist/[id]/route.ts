import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import { createWaitlistStore, WAITLIST_STRINGS } from '@/lib/sales/waitlist';

type RouteParams = { params: Promise<{ id: string }> };

/**
 * DELETE /api/sales/waitlist/[id] — cancel a waitlist entry
 * (soft: status='cancelled', so the history is preserved).
 */
export async function DELETE(_request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const store = createWaitlistStore(supabase);
    try {
      const waitlist = await store.cancel(id, accountId);
      if (!waitlist) {
        return NextResponse.json(
          { error: WAITLIST_STRINGS['sales.waitlist.notFound'] },
          { status: 404 }
        );
      }
      return NextResponse.json({ waitlist });
    } catch (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: WAITLIST_STRINGS['sales.waitlist.unavailable'] },
          { status: 500 }
        );
      }
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Unknown error' },
        { status: 500 }
      );
    }
  } catch (error) {
    return toErrorResponse(error);
  }
}
