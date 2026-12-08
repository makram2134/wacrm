import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';

type Params = { params: Promise<{ id: string }> };

/**
 * Returned when `conversations.snooze_until` does not exist yet —
 * migration 071_conversation_snooze has not been applied. The inbox
 * list reads snooze state fail-open (a missing column just means
 * "nothing snoozed"), but a write has nothing to write to, so it
 * fails loudly here instead of pretending it worked.
 */
const MIGRATION_PENDING =
  'Snooze is not available yet: migration 071_conversation_snooze has not been applied.';

/** Postgres "undefined column" — the snooze column is missing. */
function isMissingColumn(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '42703'
  );
}

async function loadConversation(
  supabase: Awaited<ReturnType<typeof requireRole>>['supabase'],
  accountId: string,
  id: string,
  select: string,
) {
  return supabase
    .from('conversations')
    .select(select)
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle();
}

/**
 * POST /api/conversations/[id]/snooze  (agent+)
 *
 * Body: { snooze_until: <ISO timestamp string> | null }
 *   - a timestamp snoozes the conversation until then (the inbox
 *     hides it from the main list until due);
 *   - null clears the snooze (unsnooze).
 *
 * The conversation must belong to the caller's account (404
 * otherwise). Returns 500 "migration pending" when the
 * `snooze_until` column does not exist yet.
 */
export async function POST(request: Request, { params }: Params) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const { snooze_until } = body as { snooze_until?: unknown };

    if (snooze_until !== null && typeof snooze_until !== 'string') {
      return NextResponse.json(
        { error: 'snooze_until must be an ISO timestamp string or null' },
        { status: 400 },
      );
    }
    if (typeof snooze_until === 'string' && !Number.isFinite(Date.parse(snooze_until))) {
      return NextResponse.json(
        { error: 'snooze_until is not a valid timestamp' },
        { status: 400 },
      );
    }

    const { data: conversation, error: loadError } = await loadConversation(
      supabase,
      accountId,
      id,
      'id',
    );
    if (loadError || !conversation) {
      return NextResponse.json(
        { error: 'Conversation not found' },
        { status: 404 },
      );
    }

    const { error: updateError } = await supabase
      .from('conversations')
      .update({ snooze_until: snooze_until ?? null })
      .eq('id', id)
      .eq('account_id', accountId);

    if (updateError) {
      if (isMissingColumn(updateError)) {
        return NextResponse.json({ error: MIGRATION_PENDING }, { status: 500 });
      }
      console.error(
        '[conversations/snooze] DB update failed:',
        updateError.message,
      );
      return NextResponse.json(
        { error: 'Could not update snooze state' },
        { status: 500 },
      );
    }

    return NextResponse.json({
      success: true,
      conversation_id: id,
      snooze_until: snooze_until ?? null,
    });
  } catch (error) {
    console.error('Error in conversation snooze POST:', error);
    return toErrorResponse(error);
  }
}

/**
 * GET /api/conversations/[id]/snooze  (agent+)
 *
 * Returns { snooze_until } for one conversation (null = not
 * snoozed). 500 "migration pending" when the column is absent.
 */
export async function GET(_request: Request, { params }: Params) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const { data: conversation, error } = await loadConversation(
      supabase,
      accountId,
      id,
      'id, snooze_until',
    );
    if (error) {
      if (isMissingColumn(error)) {
        return NextResponse.json({ error: MIGRATION_PENDING }, { status: 500 });
      }
      console.error(
        '[conversations/snooze] DB read failed:',
        error.message,
      );
      return NextResponse.json(
        { error: 'Could not read snooze state' },
        { status: 500 },
      );
    }
    if (!conversation) {
      return NextResponse.json(
        { error: 'Conversation not found' },
        { status: 404 },
      );
    }

    return NextResponse.json({
      snooze_until: (conversation as { snooze_until?: string | null })
        .snooze_until ?? null,
    });
  } catch (error) {
    console.error('Error in conversation snooze GET:', error);
    return toErrorResponse(error);
  }
}
