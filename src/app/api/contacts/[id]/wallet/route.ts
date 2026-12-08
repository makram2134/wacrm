import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { createSupabaseWalletStore } from '@/lib/payments/wallet';
import { isMissingTableError } from '@/lib/sales/db';

async function findContact(
  supabase: SupabaseClient,
  accountId: string,
  contactId: string
) {
  const { data, error } = await supabase
    .from('contacts')
    .select('id')
    .eq('id', contactId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

/**
 * Map a thrown error to a response. Validation errors from the
 * wallet store (plain Errors) are 400s; PostgREST errors (they
 * carry a `code`) are 500s, with the missing-table case called
 * out as "not available yet".
 */
function walletErrorResponse(error: unknown): NextResponse {
  if (isMissingTableError(error)) {
    return NextResponse.json(
      { error: 'wallet is not available yet' },
      { status: 500 }
    );
  }
  if (error && typeof error === 'object' && 'code' in error) {
    const raw = error as { message?: unknown };
    const message =
      typeof raw.message === 'string' ? raw.message : 'database error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
  if (error instanceof Error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
  return toErrorResponse(error);
}

/**
 * GET /api/contacts/[id]/wallet — the contact's wallet balance
 * plus ledger, newest first. A missing wallet table (migration
 * 075 not applied) reads as an empty wallet, never a 500.
 *
 * POST /api/contacts/[id]/wallet — top up or adjust the balance.
 * Body: { action: 'topup' | 'adjust', amount_rs, note? }
 * topup adds amount_rs (> 0); adjust sets the balance to
 * amount_rs (>= 0) and records the difference as an
 * 'adjustment' transaction.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id: contactId } = await params;

    const contact = await findContact(supabase, accountId, contactId);
    if (!contact) {
      return NextResponse.json({ error: 'contact not found' }, { status: 404 });
    }

    const store = createSupabaseWalletStore(supabase);
    const balanceRs = await store.getBalance(accountId, contactId);
    const transactions = await store.listTransactions(accountId, contactId);
    return NextResponse.json({ balance_rs: balanceRs, transactions });
  } catch (error) {
    return walletErrorResponse(error);
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id: contactId } = await params;

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'body must be a JSON object' },
        { status: 400 }
      );
    }
    const { action, amount_rs, note } = body as {
      action?: unknown;
      amount_rs?: unknown;
      note?: unknown;
    };

    if (action !== 'topup' && action !== 'adjust') {
      return NextResponse.json(
        { error: "action must be 'topup' or 'adjust'" },
        { status: 400 }
      );
    }
    if (typeof amount_rs !== 'number' || !Number.isFinite(amount_rs)) {
      return NextResponse.json(
        { error: 'amount_rs must be a number' },
        { status: 400 }
      );
    }
    if (action === 'topup' && amount_rs <= 0) {
      return NextResponse.json(
        { error: 'top-up amount must be greater than 0' },
        { status: 400 }
      );
    }
    if (action === 'adjust' && amount_rs < 0) {
      return NextResponse.json(
        { error: 'adjusted balance must be 0 or greater' },
        { status: 400 }
      );
    }
    if (note !== undefined && note !== null && typeof note !== 'string') {
      return NextResponse.json(
        { error: 'note must be a string' },
        { status: 400 }
      );
    }

    const contact = await findContact(supabase, accountId, contactId);
    if (!contact) {
      return NextResponse.json({ error: 'contact not found' }, { status: 404 });
    }

    const store = createSupabaseWalletStore(supabase);
    const balanceRs =
      action === 'topup'
        ? await store.topUp(accountId, contactId, amount_rs, note ?? null)
        : await store.adjust(accountId, contactId, amount_rs, note ?? null);
    return NextResponse.json({ balance_rs: balanceRs });
  } catch (error) {
    return walletErrorResponse(error);
  }
}
