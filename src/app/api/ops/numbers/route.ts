/**
 * Multi-number inbox — API (Phase 6, Worker D, feature 3).
 *
 * GET /api/ops/numbers — list the account's registered number
 *   slots (phone_numbers, migration 080) plus the primary number
 *   the account already sends through (`whatsapp_config`
 *   phone_number_id). Today that is ONE number: no second number
 *   has been provided by the user, so `numbers` is empty until one
 *   is registered and `has_second_number` is false.
 * POST /api/ops/numbers — register a number slot (config ONLY).
 *   Body: { phone_number_id, display_number?, label?, is_primary? }.
 *   Stores the config and nothing else: it does NOT verify with
 *   Meta, does NOT connect a number, and does NOT change which
 *   number sends messages. The response says so explicitly
 *   (`meta_verified: false`).
 *
 * Until migration 080 is applied the table does not exist: GET
 * returns the whatsapp_config primary with an empty slot list, and
 * POST answers 503.
 */

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import { getT, type TranslateValues } from '@/lib/i18n/translate';
import {
  getActiveNumber,
  hasSecondNumber,
  validatePhoneNumberSlot,
  type PhoneNumberSlot,
} from '@/lib/ops/multi-number';

const t = getT('Ops');

function tOps(key: string, fallback: string, values?: TranslateValues): string {
  const out = t(key, values);
  return out === `Ops.${key}` ? fallback : out;
}

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const { data: config } = await supabase
      .from('whatsapp_config')
      .select('phone_number_id')
      .eq('account_id', accountId)
      .maybeSingle();
    const primaryPhoneNumberId =
      (config as { phone_number_id?: string | null } | null)
        ?.phone_number_id ?? null;

    const { data, error } = await supabase
      .from('phone_numbers')
      .select(
        'id, account_id, phone_number_id, display_number, label, is_primary, status, created_at',
      )
      .eq('account_id', accountId)
      .order('is_primary', { ascending: false })
      .order('created_at', { ascending: true });
    if (error) {
      if (isMissingTableError(error)) {
        // Migration 080 not applied yet — the one configured number
        // is still the whatsapp_config primary; no slots exist.
        return NextResponse.json({
          numbers: [],
          primary_phone_number_id: primaryPhoneNumberId,
          active_phone_number_id: primaryPhoneNumberId,
          has_second_number: false,
          tables_pending: true,
        });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const numbers = (data ?? []) as PhoneNumberSlot[];
    return NextResponse.json({
      numbers,
      primary_phone_number_id: primaryPhoneNumberId,
      active_phone_number_id:
        getActiveNumber(numbers)?.phone_number_id ?? primaryPhoneNumberId,
      has_second_number: hasSecondNumber(numbers),
      tables_pending: false,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: tOps('numbers.invalidJson', 'Invalid JSON body') },
        { status: 400 },
      );
    }
    const record =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};

    const validationError = validatePhoneNumberSlot({
      phone_number_id:
        typeof record.phone_number_id === 'string'
          ? record.phone_number_id
          : '',
      display_number:
        typeof record.display_number === 'string'
          ? record.display_number
          : null,
      label: typeof record.label === 'string' ? record.label : undefined,
      is_primary: record.is_primary === true,
    });
    if (validationError) {
      const message: Record<string, string> = {
        phone_number_id_required: tOps(
          'numbers.phoneNumberIdRequired',
          'phone_number_id is required',
        ),
        display_number_invalid: tOps(
          'numbers.displayNumberInvalid',
          'display_number must look like an international number, e.g. +92 300 1234567',
        ),
        label_required: tOps(
          'numbers.labelRequired',
          'label must not be empty',
        ),
      };
      return NextResponse.json(
        { error: message[validationError], code: validationError },
        { status: 400 },
      );
    }

    const phoneNumberId = (record.phone_number_id as string).trim();
    const displayNumber =
      typeof record.display_number === 'string' &&
      record.display_number.trim()
        ? record.display_number.trim()
        : null;
    const label =
      typeof record.label === 'string' && record.label.trim()
        ? record.label.trim()
        : displayNumber ?? phoneNumberId;
    const isPrimary = record.is_primary === true;

    // Duplicate guard: one slot per Meta phone_number_id per account.
    const { data: existing, error: existingError } = await supabase
      .from('phone_numbers')
      .select('id')
      .eq('account_id', accountId)
      .eq('phone_number_id', phoneNumberId)
      .maybeSingle();
    if (existingError) {
      if (isMissingTableError(existingError)) {
        return NextResponse.json(
          {
            error: tOps(
              'numbers.notAvailable',
              'Phone numbers are not available yet — migration 080 has not been applied',
            ),
          },
          { status: 503 },
        );
      }
      return NextResponse.json(
        { error: existingError.message },
        { status: 500 },
      );
    }
    if (existing) {
      return NextResponse.json(
        {
          error: tOps(
            'numbers.duplicateNumber',
            'This number is already registered',
          ),
          code: 'duplicate_number',
        },
        { status: 409 },
      );
    }

    // At most one primary per account — demote the old one first.
    if (isPrimary) {
      await supabase
        .from('phone_numbers')
        .update({ is_primary: false })
        .eq('account_id', accountId)
        .eq('is_primary', true);
    }

    const { data, error } = await supabase
      .from('phone_numbers')
      .insert({
        account_id: accountId,
        phone_number_id: phoneNumberId,
        display_number: displayNumber,
        label,
        is_primary: isPrimary,
        status: 'pending',
      })
      .select(
        'id, account_id, phone_number_id, display_number, label, is_primary, status, created_at',
      )
      .single();
    if (error || !data) {
      return NextResponse.json(
        { error: error?.message ?? 'Failed to register number' },
        { status: 500 },
      );
    }

    return NextResponse.json(
      {
        number: data,
        // Config only — nothing was verified with Meta.
        meta_verified: false,
        note: tOps(
          'numbers.registeredConfigOnly',
          'Saved as configuration only — this number is not verified with Meta and cannot send until it is connected through WhatsApp setup',
        ),
      },
      { status: 201 },
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}
