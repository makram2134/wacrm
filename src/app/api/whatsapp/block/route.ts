import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { blockUsers } from '@/lib/whatsapp/meta-api';
import { decrypt } from '@/lib/whatsapp/encryption';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

/**
 * POST /api/whatsapp/block
 *
 * Body: { contact_id: <contact UUID> }
 *
 * Blocks the contact at the Meta level (Block Users API) and records
 * `contacts.is_blocked`. A blocked user cannot message or call the
 * business, and the business cannot message them.
 *
 * Meta's hard rule: only users who messaged the business in the last
 * 24 hours can be blocked. Anyone else lands in `failed_users`
 * (error 131047) and the HTTP call still returns 200 — so we inspect
 * the per-user lists and report the failure instead of pretending it
 * worked. The local flag is only set when Meta actually blocked them.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json();
    const { contact_id } = body as { contact_id?: string };

    if (!contact_id) {
      return NextResponse.json(
        { error: t('block.contactIdRequired') },
        { status: 400 },
      );
    }

    const { data: contact, error: contactError } = await supabase
      .from('contacts')
      .select('id, phone, wa_user_id, is_blocked')
      .eq('id', contact_id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (contactError || !contact) {
      return NextResponse.json(
        { error: t('block.contactNotFound') },
        { status: 404 },
      );
    }

    if (contact.is_blocked) {
      return NextResponse.json({ success: true, alreadyBlocked: true });
    }

    const sendTarget = resolveContactSendTarget(contact);
    if (!sendTarget) {
      return NextResponse.json(
        { error: t('block.contactNoPhone') },
        { status: 400 },
      );
    }
    // Block Users takes E.164 with a leading "+"; the send target is
    // digits-only (sanitizePhoneForMeta strips it). BSUID targets pass
    // through unchanged.
    const blockUser = sendTarget.isPhone
      ? `+${sendTarget.target.replace(/^\+/, '')}`
      : sendTarget.target;

    const { data: config, error: configError } = await supabase
      .from('whatsapp_config')
      .select('phone_number_id, access_token')
      .eq('account_id', accountId)
      .single();

    if (configError || !config) {
      return NextResponse.json(
        { error: t('common.whatsappNotConfiguredDot') },
        { status: 400 },
      );
    }

    const accessToken = decrypt(config.access_token);

    let result;
    try {
      result = await blockUsers({
        phoneNumberId: config.phone_number_id,
        accessToken,
        users: [blockUser],
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : t('block.unknownMetaError');
      console.error('[whatsapp/block] Meta block failed:', message);
      return NextResponse.json(
        { error: t('block.metaError', { message }) },
        { status: 502 },
      );
    }

    // Meta answers 200 even when the user was refused (24h rule) —
    // the refusal rides in failed_users. Only set the flag on a real block.
    if (result.failed.length > 0) {
      const reason = result.failed[0]?.message ?? t('block.unknownMetaError');
      return NextResponse.json(
        { error: t('block.metaRefused', { message: reason }) },
        { status: 400 },
      );
    }

    const { error: updateError } = await supabase
      .from('contacts')
      .update({ is_blocked: true })
      .eq('id', contact_id)
      .eq('account_id', accountId);

    if (updateError) {
      console.error('[whatsapp/block] DB flag update failed:', updateError.message);
      return NextResponse.json(
        { error: t('block.dbUpdateFailed') },
        { status: 500 },
      );
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error in WhatsApp block POST:', error);
    return toErrorResponse(error);
  }
}
