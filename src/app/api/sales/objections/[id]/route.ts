import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';

type RouteParams = { params: Promise<{ id: string }> };

/**
 * GET /api/sales/objections/[id] — one objection reply, scoped
 * to the account.
 *
 * PUT / PATCH /api/sales/objections/[id] — update trigger, reply
 * or is_active.
 *
 * DELETE /api/sales/objections/[id] — hard delete (nothing
 * references an objection row).
 */
export async function GET(_request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const { data, error } = await supabase
      .from('ai_objections')
      .select('*')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'objection not found' },
          { status: 404 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json(
        { error: 'objection not found' },
        { status: 404 },
      );
    }
    return NextResponse.json({ objection: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}

async function updateObjection(request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'objection must be a JSON object' },
        { status: 400 },
      );
    }

    const patch: Record<string, unknown> = {};
    if (body.trigger !== undefined) {
      const trigger =
        typeof body.trigger === 'string' ? body.trigger.trim() : '';
      if (!trigger) {
        return NextResponse.json(
          { error: 'trigger must not be empty' },
          { status: 400 },
        );
      }
      patch.trigger = trigger;
    }
    if (body.reply !== undefined) {
      const reply = typeof body.reply === 'string' ? body.reply.trim() : '';
      if (!reply) {
        return NextResponse.json(
          { error: 'reply must not be empty' },
          { status: 400 },
        );
      }
      patch.reply = reply;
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
      .from('ai_objections')
      .update(patch)
      .eq('id', id)
      .eq('account_id', accountId)
      .select()
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'objections are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json(
        { error: 'objection not found' },
        { status: 404 },
      );
    }
    return NextResponse.json({ objection: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request, { params }: RouteParams) {
  return updateObjection(request, { params });
}

export async function PATCH(request: Request, { params }: RouteParams) {
  return updateObjection(request, { params });
}

export async function DELETE(_request: Request, { params }: RouteParams) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;

    const { data, error } = await supabase
      .from('ai_objections')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId)
      .select()
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'objections are not available yet' },
          { status: 500 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json(
        { error: 'objection not found' },
        { status: 404 },
      );
    }
    return NextResponse.json({ objection: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}
