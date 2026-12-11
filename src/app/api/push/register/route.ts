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
//
// Fallback auth: if the cookie session is missing, an
// `Authorization: Bearer <supabase-access-token>` header is also
// accepted (the shell may send its access token directly in future —
// e.g. before WebView cookies are loaded). The bearer token is
// verified with Supabase auth and the account resolved from the
// caller's profile exactly like the cookie path, and the write runs
// on a client carrying that token, so RLS applies identically. The
// cookie path stays primary and unchanged for existing clients.
// ============================================================

import { NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import {
  getCurrentAccount,
  toErrorResponse,
  UnauthorizedError,
} from '@/lib/auth/account';

interface CallerContext {
  supabase: SupabaseClient;
  userId: string;
  accountId: string;
}

/**
 * Resolve the caller from an `Authorization: Bearer` Supabase access
 * token. Throws UnauthorizedError for anything that doesn't verify —
 * the caller treats that exactly like a missing cookie session.
 */
async function getAccountFromBearer(request: Request): Promise<CallerContext> {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const accessToken = match?.[1]?.trim() ?? '';
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!accessToken || accessToken.length > 8192 || !url || !anonKey) {
    throw new UnauthorizedError();
  }

  const supabase = createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const {
    data: { user },
    error: userErr,
  } = await supabase.auth.getUser(accessToken);
  if (userErr || !user) {
    throw new UnauthorizedError();
  }

  const { data: profile, error: profileErr } = await supabase
    .from('profiles')
    .select('account_id')
    .eq('user_id', user.id)
    .maybeSingle();
  if (profileErr || !profile?.account_id) {
    throw new UnauthorizedError();
  }

  return { supabase, userId: user.id, accountId: profile.account_id };
}

/**
 * Cookie session first (existing clients, unchanged); only a missing
 * session (UnauthorizedError) falls through to the Bearer fallback.
 * Any other failure (e.g. profile not linked to an account) is the
 * caller's real state and propagates as before.
 */
async function resolveCaller(request: Request): Promise<CallerContext> {
  try {
    const { supabase, userId, accountId } = await getCurrentAccount();
    return { supabase, userId, accountId };
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      return getAccountFromBearer(request);
    }
    throw err;
  }
}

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
    const { supabase, userId, accountId } = await resolveCaller(request);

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
    const { supabase, accountId } = await resolveCaller(request);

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
