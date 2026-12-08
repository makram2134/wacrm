import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

/**
 * POST /api/whatsapp/delete-message
 *
 * Body: { message_id: <internal message UUID> }
 *
 * Deletes a message from wacrm only (the row + its reactions cascade).
 * This is a LOCAL delete: Meta's Cloud API offers no way to recall or
 * delete a message from the customer's phone, so a deleted message
 * stays on the other side. The UI says so plainly.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json();
    const { message_id } = body as { message_id?: string };

    if (!message_id) {
      return NextResponse.json(
        { error: t('deleteMessage.messageIdRequired') },
        { status: 400 },
      );
    }

    // Verify the message belongs to this account before deleting.
    const { data: message, error: msgError } = await supabase
      .from('messages')
      .select('id, conversation_id')
      .eq('id', message_id)
      .maybeSingle();

    if (msgError || !message) {
      return NextResponse.json(
        { error: t('deleteMessage.messageNotFound') },
        { status: 404 },
      );
    }

    const { data: conversation, error: convError } = await supabase
      .from('conversations')
      .select('id')
      .eq('id', message.conversation_id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (convError || !conversation) {
      return NextResponse.json(
        { error: t('deleteMessage.messageNotFound') },
        { status: 404 },
      );
    }

    const { error: deleteError } = await supabase
      .from('messages')
      .delete()
      .eq('id', message_id);

    if (deleteError) {
      console.error('[whatsapp/delete-message] DB delete failed:', deleteError.message);
      return NextResponse.json(
        { error: t('deleteMessage.dbDeleteFailed') },
        { status: 500 },
      );
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error in WhatsApp delete-message POST:', error);
    return toErrorResponse(error);
  }
}
