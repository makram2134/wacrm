// ============================================================
// POST /api/push/register — register this device's FCM token so
// the WhatsApp webhook can push new-message notifications to it.
// DELETE /api/push/register — unregister one token (e.g. logout).
//
// Called by the WA CRM Inbox Android app with the site's own login
// cookies; getCurrentAccount() resolves the caller's account from
// their session, so a token can only ever be registered for the
// caller's own account. Upsert on (account_id, token): re-registering
// the same device refreshes its row instead of duplicating it.
// ============================================================

import { NextResponse } from 'next/server';

import {
  getCurrentAccount,
  toErrorResponse,
  UnauthorizedError,
} from '@/lib/auth/account';

function parseToken(request: Request): Promise<string | null> {
  return request
    .json()
    .then((body: unknown) => {
      const token =
        body !== null &&
        typeof body === 'object' &&
        'token' in body &&
        typeof (body as { token: unknown }).token === 'string'
          ? ((body as { token: string }).token ?? '').trim()
          : '';
      return token && token.length <= 4096 ? token : null;
    })
    .catch(() => null);
}

export async function POST(request: Request) {
  try {
    const { supabase, userId, accountId } = await getCurrentAccount();

    const token = await parseToken(request);
    if (!token) {
      return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
    }

    const { error } = await supabase.from('device_tokens').upsert(
      {
        account_id: accountId,
        user_id: userId,
        token,
        platform: 'android',
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'account_id,token' }
    );

    if (error) {
      console.error('[push/register] upsert failed:', error.message);
      return NextResponse.json(
        { error: 'Could not register device' },
        { status: 500 }
      );
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      // Visible in Vercel runtime logs: the app posted without a
      // session (not signed in yet, or cookies not loaded) — the app
      // retries after sign-in, so a lone 401 is expected; a steady
      // stream of them means the app never gets a session.
      console.warn('[push/register] unauthenticated registration attempt');
    }
    return toErrorResponse(err);
  }
}

export async function DELETE(request: Request) {
  try {
    const { supabase, accountId } = await getCurrentAccount();

    const token = await parseToken(request);
    if (!token) {
      return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
    }

    const { error } = await supabase
      .from('device_tokens')
      .delete()
      .eq('account_id', accountId)
      .eq('token', token);

    if (error) {
      console.error('[push/register] delete failed:', error.message);
      return NextResponse.json(
        { error: 'Could not unregister device' },
        { status: 500 }
      );
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
