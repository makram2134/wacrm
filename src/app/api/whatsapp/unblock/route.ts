import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { unblockUsers } from '@/lib/whatsapp/meta-api';
import { decrypt } from '@/lib/whatsapp/encryption';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

/**
 * POST /api/whatsapp/unblock
 *
 * Body: { contact_id: <contact UUID> }
 *
 * Unblocks the contact at the Meta level (Block Users API, DELETE) and
 * clears `contacts.is_blocked`. Mirrors /block: the flag is only cleared
 * when Meta actually removed the user.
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

    if (!contact.is_blocked) {
      return NextResponse.json({ success: true, alreadyUnblocked: true });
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
      result = await unblockUsers({
        phoneNumberId: config.phone_number_id,
        accessToken,
        users: [blockUser],
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : t('block.unknownMetaError');
      console.error('[whatsapp/unblock] Meta unblock failed:', message);
      return NextResponse.json(
        { error: t('block.metaError', { message }) },
        { status: 502 },
      );
    }

    if (result.failed.length > 0) {
      const reason = result.failed[0]?.message ?? t('block.unknownMetaError');
      return NextResponse.json(
        { error: t('block.metaRefused', { message: reason }) },
        { status: 400 },
      );
    }

    const { error: updateError } = await supabase
      .from('contacts')
      .update({ is_blocked: false })
      .eq('id', contact_id)
      .eq('account_id', accountId);

    if (updateError) {
      console.error('[whatsapp/unblock] DB flag update failed:', updateError.message);
      return NextResponse.json(
        { error: t('block.dbUpdateFailed') },
        { status: 500 },
      );
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error in WhatsApp unblock POST:', error);
    return toErrorResponse(error);
  }
}
