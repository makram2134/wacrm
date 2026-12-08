/**
 * Per-chat message scheduling — API (Phase 6, Worker D, feature 1).
 *
 * POST /api/ops/scheduled-messages — schedule a message in a chat.
 *   Body: { conversation_id, body, scheduled_at (ISO) }.
 *   Agent+ only. Validates the body + future time, resolves the
 *   conversation's contact, stores a `draft` row. A payment
 *   confirmation body is REFUSED here (400, payment_confirmation)
 *   — scheduled sends must never carry one; the runner also skips
 *   any that slips in, so the guard holds on both sides.
 * GET /api/ops/scheduled-messages — list the account's scheduled
 *   messages, newest first; optional ?conversation_id= filter.
 *
 * i18n: strings go through `tOps` — the `Ops` namespace is merged
 * by the coordinator; until then the English fallback is returned
 * (next-intl returns the key path for a missing key, which tOps
 * detects and replaces).
 */

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getT, type TranslateValues } from '@/lib/i18n/translate';
import {
  createScheduledMessagesDb,
  validateScheduledMessage,
  isPaymentConfirmation,
} from '@/lib/ops/scheduled-messages';
import { supabaseAdmin } from '@/lib/flows/admin-client';

const t = getT('Ops');

function tOps(key: string, fallback: string, values?: TranslateValues): string {
  const out = t(key, values);
  return out === `Ops.${key}` ? fallback : out;
}

export async function GET(request: Request) {
  try {
    const { accountId } = await requireRole('agent');
    const conversationId =
      new URL(request.url).searchParams.get('conversation_id') ?? undefined;
    const db = createScheduledMessagesDb();
    const messages = await db.listScheduledMessages(accountId, conversationId);
    return NextResponse.json({ messages });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { accountId } = await requireRole('agent');

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: tOps('scheduledMessages.invalidJson', 'Invalid JSON body') },
        { status: 400 },
      );
    }
    const record =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};

    const validationError = validateScheduledMessage(
      record.body,
      record.scheduled_at,
    );
    if (validationError) {
      const message: Record<string, string> = {
        body_required: tOps(
          'scheduledMessages.bodyRequired',
          'Message body is required',
        ),
        body_too_long: tOps(
          'scheduledMessages.bodyTooLong',
          'Message body is too long (max 4096 characters)',
        ),
        scheduled_at_required: tOps(
          'scheduledMessages.scheduledAtRequired',
          'scheduled_at is required',
        ),
        scheduled_at_invalid: tOps(
          'scheduledMessages.scheduledAtInvalid',
          'scheduled_at is not a valid date',
        ),
        scheduled_at_past: tOps(
          'scheduledMessages.scheduledAtPast',
          'scheduled_at must be in the future',
        ),
      };
      return NextResponse.json(
        { error: message[validationError], code: validationError },
        { status: 400 },
      );
    }

    if (typeof record.conversation_id !== 'string' || !record.conversation_id) {
      return NextResponse.json(
        {
          error: tOps(
            'scheduledMessages.conversationRequired',
            'conversation_id is required',
          ),
        },
        { status: 400 },
      );
    }

    // Payment guard at the door: never schedule a payment
    // confirmation for later delivery.
    if (isPaymentConfirmation(record.body as string)) {
      return NextResponse.json(
        {
          error: tOps(
            'scheduledMessages.paymentConfirmationRefused',
            'Payment confirmations cannot be scheduled — they belong to the payment flow',
          ),
          code: 'payment_confirmation',
        },
        { status: 400 },
      );
    }

    const admin = supabaseAdmin();
    const { data: conversation, error: convError } = await admin
      .from('conversations')
      .select('id, contact_id')
      .eq('id', record.conversation_id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (convError || !conversation) {
      return NextResponse.json(
        {
          error: tOps(
            'scheduledMessages.conversationNotFound',
            'Conversation not found',
          ),
        },
        { status: 404 },
      );
    }

    const db = createScheduledMessagesDb();
    const inserted = await db.insertScheduledMessage({
      account_id: accountId,
      conversation_id: record.conversation_id,
      contact_id: (conversation as { contact_id: string }).contact_id,
      body: (record.body as string).trim(),
      scheduled_at: record.scheduled_at as string,
    });
    if (!inserted) {
      return NextResponse.json(
        {
          error: tOps(
            'scheduledMessages.notAvailable',
            'Scheduled messages are not available yet — migration 080 has not been applied',
          ),
        },
        { status: 503 },
      );
    }
    return NextResponse.json(
      { success: true, id: inserted.id, status: 'draft' },
      { status: 201 },
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}
