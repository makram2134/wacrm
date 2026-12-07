// ============================================================
// Send an FCM push to every Android device registered for an
// account when a new customer WhatsApp message arrives.
//
// Data-only message (no "notification" payload): the app's
// MyFirebaseMessagingService always receives it — foreground and
// background — and builds the notification itself, with the
// conversation deep link and the total unread badge count.
//
// Best-effort by design: this never throws. A missing Firebase key,
// a failed send, or a stale token table must never break the
// webhook — the message is already stored and the inbox already
// updated by the time this runs.
// ============================================================

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Messaging, SendResponse } from 'firebase-admin/messaging';

import { getFirebaseMessaging } from './firebase-admin';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null;
function supabaseAdmin(): SupabaseClient {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );
  }
  return _adminClient as SupabaseClient;
}

export interface NewMessagePush {
  accountId: string;
  /** Sender name shown as the notification title. */
  title: string;
  /** Message preview shown as the notification body. */
  body: string;
  /** Conversation opened when the notification is tapped. */
  conversationId: string;
}

const INVALID_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? text.slice(0, maxChars - 1) + '…' : text;
}

/**
 * Production entry point: resolves the Firebase + Supabase clients
 * itself. Never throws — a missing key or a failed send just means
 * no push for this message.
 */
export async function sendNewMessagePush(input: NewMessagePush): Promise<void> {
  try {
    const messaging = getFirebaseMessaging();
    if (!messaging) return;
    await sendNewMessagePushWith(input, messaging, supabaseAdmin());
  } catch (err) {
    console.error('[push] send failed:', err);
  }
}

/**
 * The same send, with its clients injected — this is what the unit
 * tests drive, with a fake Messaging and a fake Supabase client.
 * Also never throws: callers (and the webhook) must not fail over a
 * notification.
 */
export async function sendNewMessagePushWith(
  input: NewMessagePush,
  messaging: Messaging,
  admin: SupabaseClient
): Promise<void> {
  try {
    const { data: tokenRows, error: tokenError } = await admin
      .from('device_tokens')
      .select('token')
      .eq('account_id', input.accountId);

    if (tokenError) {
      console.error('[push] device token lookup failed:', tokenError.message);
      return;
    }
    const tokens: string[] = [
      ...new Set<string>(
        (tokenRows ?? []).map((r: { token: string }) => r.token as string)
      ),
    ];
    if (tokens.length === 0) return;

    // Total unread conversations for the badge count. Read AFTER the
    // webhook's unread bump, so the number on the phone matches the
    // inbox the user opens.
    const { data: convRows } = await admin
      .from('conversations')
      .select('unread_count')
      .eq('account_id', input.accountId)
      .gt('unread_count', 0);
    const unreadTotal = (convRows ?? []).reduce(
      (sum: number, row: { unread_count: number | null }) =>
        sum + (row.unread_count ?? 0),
      0
    );

    // FCM data values must be strings; keep the payload well under
    // the 4 KiB data-message limit.
    const data = {
      title: truncate(input.title || 'WhatsApp', 100),
      body: truncate(input.body || 'New message', 200),
      conversation_id: input.conversationId,
      unread_count: String(unreadTotal),
    };

    const response = await messaging.sendEachForMulticast({ tokens, data });

    const invalidTokens = response.responses
      .map((r: SendResponse, i: number) =>
        !r.success && r.error && INVALID_TOKEN_CODES.has(r.error.code)
          ? tokens[i]
          : null
      )
      .filter((t: string | null): t is string => t !== null);
    if (invalidTokens.length > 0) {
      await admin
        .from('device_tokens')
        .delete()
        .eq('account_id', input.accountId)
        .in('token', invalidTokens);
    }

    console.info(
      `[push] new-message push: ${response.successCount}/${tokens.length} delivered` +
        (response.failureCount > 0 ? `, ${response.failureCount} failed` : '') +
        ` (account ${input.accountId.slice(0, 8)}…)`
    );
  } catch (err) {
    console.error('[push] send failed:', err);
  }
}
