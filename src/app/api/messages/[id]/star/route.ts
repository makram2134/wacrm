import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

/**
 * POST /api/messages/[id]/star
 *
 * Body: { starred: boolean }
 *
 * Stars / unstars one message for the inbox toolbar. Local-only
 * flag — Meta has no starring concept, so nothing leaves wacrm.
 *
 * The `messages.is_starred` column lands with migration
 * 072_message_starred.sql. Until it is applied the UPDATE fails
 * with Postgres 42703 (undefined_column); that case returns a
 * clear 503 instead of a generic 500 so the deploy order (code
 * first, migration second) is diagnosable from the client.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id: messageId } = await context.params;

    const body = await request.json();
    const { starred } = body as { starred?: unknown };

    if (typeof starred !== 'boolean') {
      return NextResponse.json(
        { error: t('starMessage.starredRequired') },
        { status: 400 },
      );
    }

    // Verify the message belongs to this account before writing.
    const { data: message, error: msgError } = await supabase
      .from('messages')
      .select('id, conversation_id')
      .eq('id', messageId)
      .maybeSingle();

    if (msgError || !message) {
      return NextResponse.json(
        { error: t('starMessage.messageNotFound') },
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
        { error: t('starMessage.messageNotFound') },
        { status: 404 },
      );
    }

    const { error: updateError } = await supabase
      .from('messages')
      .update({ is_starred: starred })
      .eq('id', messageId);

    if (updateError) {
      // Literal, not a catalogue key: this fires before the i18n
      // merge lands too, and the message must name the missing
      // migration rather than echo a key path.
      if ((updateError as { code?: string }).code === '42703') {
        return NextResponse.json(
          {
            error:
              'Message starring is not available yet — migration 072_message_starred.sql has not been applied.',
          },
          { status: 503 },
        );
      }
      console.error('[messages/star] DB update failed:', updateError.message);
      return NextResponse.json(
        { error: t('starMessage.updateFailed') },
        { status: 500 },
      );
    }

    return NextResponse.json({ success: true, starred });
  } catch (error) {
    console.error('Error in messages star POST:', error);
    return toErrorResponse(error);
  }
}
