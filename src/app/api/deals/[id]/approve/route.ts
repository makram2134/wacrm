// POST /api/deals/[id]/approve — review-approve flow.
//
// Body: { distribution_id, contact_ids? }
//   - contact_ids omitted → send to every recipient the AI
//     included (status approved_pending).
//   - contact_ids given → send only to those (the reviewer can
//     deselect anyone before approving).
// Sends via the shared broadcast pipeline (approved template
// only); the fan-out runs in after().

import { after, NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { deliverBroadcast } from '@/lib/whatsapp/broadcast-core';
import { DealError, sendApprovedDistribution } from '@/lib/deals/service';

export const maxDuration = 60;

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const distributionId = typeof body?.distribution_id === 'string' ? body.distribution_id : '';
    if (!distributionId) {
      return NextResponse.json({ error: 'distribution_id is required' }, { status: 400 });
    }
    const contactIds = Array.isArray(body?.contact_ids)
      ? (body.contact_ids as unknown[]).filter((v): v is string => typeof v === 'string')
      : null;

    const { data: deal, error: dealError } = await supabase
      .from('marketing_deals')
      .select('*')
      .eq('account_id', accountId)
      .eq('id', id)
      .maybeSingle();
    if (dealError || !deal) {
      return NextResponse.json({ error: 'Deal not found.' }, { status: 404 });
    }
    const { data: dist, error: distError } = await supabase
      .from('marketing_deal_distributions')
      .select('id')
      .eq('account_id', accountId)
      .eq('id', distributionId)
      .eq('deal_id', id)
      .maybeSingle();
    if (distError || !dist) {
      return NextResponse.json({ error: 'Distribution not found.' }, { status: 404 });
    }

    const sent = await sendApprovedDistribution(
      supabase,
      accountId,
      userId,
      deal as never,
      distributionId,
      contactIds,
    );
    after(() => deliverBroadcast(supabase, sent.plan));
    return NextResponse.json({
      broadcast_id: sent.broadcastId,
      status: 'sending',
      sent: sent.sent,
      skipped: sent.skipped,
    });
  } catch (error) {
    if (error instanceof DealError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    return toErrorResponse(error);
  }
}
