import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/sales/faq — list the account's AI FAQ entries, newest
 * first. A missing table reads as an empty list.
 *
 * POST /api/sales/faq — create one. Body:
 *   { question, answer, is_active? }
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const { data, error } = await supabase
      .from('ai_faq_entries')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false });

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ faq: [] });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ faq: data ?? [] });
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
        { error: 'FAQ entry must be a JSON object' },
        { status: 400 },
      );
    }

    const question =
      typeof body.question === 'string' ? body.question.trim() : '';
    const answer = typeof body.answer === 'string' ? body.answer.trim() : '';
    if (!question || !answer) {
      return NextResponse.json(
        { error: 'question and answer are required' },
        { status: 400 },
      );
    }

    const { data, error } = await supabase
      .from('ai_faq_entries')
      .insert({
        account_id: accountId,
        question,
        answer,
        is_active: body.is_active === undefined ? true : Boolean(body.is_active),
      })
      .select()
      .single();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'FAQ entries are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ faq_entry: data }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
