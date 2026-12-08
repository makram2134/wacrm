import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/sales/objections — list the account's AI objection
 * replies, newest first. A missing table reads as an empty list.
 *
 * POST /api/sales/objections — create one. Body:
 *   { trigger, reply, is_active? }
 * Seed values are offered by the UI; no rows are seeded by the
 * migration (seeds are per-account).
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const { data, error } = await supabase
      .from('ai_objections')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false });

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ objections: [] });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ objections: data ?? [] });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'objection must be a JSON object' },
        { status: 400 },
      );
    }

    const trigger =
      typeof body.trigger === 'string' ? body.trigger.trim() : '';
    const reply = typeof body.reply === 'string' ? body.reply.trim() : '';
    if (!trigger || !reply) {
      return NextResponse.json(
        { error: 'trigger and reply are required' },
        { status: 400 },
      );
    }

    const { data, error } = await supabase
      .from('ai_objections')
      .insert({
        account_id: accountId,
        trigger,
        reply,
        is_active: body.is_active === undefined ? true : Boolean(body.is_active),
      })
      .select()
      .single();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'objections are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ objection: data }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
