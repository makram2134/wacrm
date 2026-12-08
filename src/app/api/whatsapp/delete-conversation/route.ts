import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

/**
 * POST /api/whatsapp/delete-conversation
 *
 * Body: { conversation_id: <conversation UUID> }
 *
 * Deletes a whole chat from wacrm: the conversation row, and its
 * messages + reactions + notifications cascade (ON DELETE CASCADE).
 * Flow runs keep their history with the conversation nulled
 * (ON DELETE SET NULL). This is a LOCAL delete — the customer keeps
 * their copy of the chat, the same as WhatsApp's own delete-chat.
 * It cannot be undone.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json();
    const { conversation_id } = body as { conversation_id?: string };

    if (!conversation_id) {
      return NextResponse.json(
        { error: t('deleteConversation.conversationIdRequired') },
        { status: 400 },
      );
    }

    const { data: conversation, error: convError } = await supabase
      .from('conversations')
      .select('id')
      .eq('id', conversation_id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (convError || !conversation) {
      return NextResponse.json(
        { error: t('common.conversationNotFound') },
        { status: 404 },
      );
    }

    const { error: deleteError } = await supabase
      .from('conversations')
      .delete()
      .eq('id', conversation_id)
      .eq('account_id', accountId);

    if (deleteError) {
      console.error('[whatsapp/delete-conversation] DB delete failed:', deleteError.message);
      return NextResponse.json(
        { error: t('deleteConversation.dbDeleteFailed') },
        { status: 500 },
      );
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error in WhatsApp delete-conversation POST:', error);
    return toErrorResponse(error);
  }
}
