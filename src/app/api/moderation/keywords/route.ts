import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';

/**
 * GET /api/moderation/keywords — list the account's spam keywords.
 * POST /api/moderation/keywords — add (or re-activate) one keyword.
 * DELETE /api/moderation/keywords — deactivate one keyword by id.
 *
 * The account's active rows are the spam auto-block blocklist
 * (feature 7, src/lib/moderation/spam.ts). An account with no active
 * rows falls back to the conservative built-in defaults, so deleting
 * every keyword does not disable the check — it restores defaults.
 * Keywords are matched whole-word and case-insensitively, so they
 * are stored trimmed and lowercased.
 */

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const { data, error } = await supabase
      .from('spam_keywords')
      .select('id, keyword, is_active, created_at')
      .eq('account_id', accountId)
      .order('created_at', { ascending: true });

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ keywords: data ?? [] });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json();
    const keyword = (body as { keyword?: string }).keyword?.trim().toLowerCase();

    if (!keyword) {
      return NextResponse.json(
        { error: 'keyword is required' },
        { status: 400 },
      );
    }
    if (keyword.length > 100) {
      return NextResponse.json(
        { error: 'keyword must be at most 100 characters' },
        { status: 400 },
      );
    }

    const { data, error } = await supabase
      .from('spam_keywords')
      .upsert(
        { account_id: accountId, keyword, is_active: true },
        { onConflict: 'account_id,keyword' },
      )
      .select('id, keyword, is_active, created_at')
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ keyword: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json();
    const { id } = body as { id?: string };

    if (!id) {
      return NextResponse.json({ error: 'id is required' }, { status: 400 });
    }

    const { data, error } = await supabase
      .from('spam_keywords')
      .update({ is_active: false })
      .eq('id', id)
      .eq('account_id', accountId)
      .select('id, keyword, is_active, created_at')
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ keyword: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}
