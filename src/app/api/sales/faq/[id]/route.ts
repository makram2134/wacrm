import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';

type RouteParams = { params: Promise<{ id: string }> };

/**
 * GET /api/sales/faq/[id] — one FAQ entry, scoped to the account.
 *
 * PUT / PATCH /api/sales/faq/[id] — update question, answer or
 * is_active.
 *
 * DELETE /api/sales/faq/[id] — hard delete (nothing references
 * an FAQ row).
 */
export async function GET(_request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const { data, error } = await supabase
      .from('ai_faq_entries')
      .select('*')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'FAQ entry not found' },
          { status: 404 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json(
        { error: 'FAQ entry not found' },
        { status: 404 },
      );
    }
    return NextResponse.json({ faq_entry: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}

async function updateFaqEntry(request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'FAQ entry must be a JSON object' },
        { status: 400 },
      );
    }

    const patch: Record<string, unknown> = {};
    if (body.question !== undefined) {
      const question =
        typeof body.question === 'string' ? body.question.trim() : '';
      if (!question) {
        return NextResponse.json(
          { error: 'question must not be empty' },
          { status: 400 },
        );
      }
      patch.question = question;
    }
    if (body.answer !== undefined) {
      const answer = typeof body.answer === 'string' ? body.answer.trim() : '';
      if (!answer) {
        return NextResponse.json(
          { error: 'answer must not be empty' },
          { status: 400 },
        );
      }
      patch.answer = answer;
    }
    if (body.is_active !== undefined) {
      patch.is_active = Boolean(body.is_active);
    }
    if (Object.keys(patch).length === 0) {
      return NextResponse.json(
        { error: 'nothing to update' },
        { status: 400 },
      );
    }
    patch.updated_at = new Date().toISOString();

    const { data, error } = await supabase
      .from('ai_faq_entries')
      .update(patch)
      .eq('id', id)
      .eq('account_id', accountId)
      .select()
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'FAQ entries are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json(
        { error: 'FAQ entry not found' },
        { status: 404 },
      );
    }
    return NextResponse.json({ faq_entry: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request, { params }: RouteParams) {
  return updateFaqEntry(request, { params });
}

export async function PATCH(request: Request, { params }: RouteParams) {
  return updateFaqEntry(request, { params });
}

export async function DELETE(_request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const { data, error } = await supabase
      .from('ai_faq_entries')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId)
      .select()
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'FAQ entries are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json(
        { error: 'FAQ entry not found' },
        { status: 404 },
      );
    }
    return NextResponse.json({ faq_entry: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}
