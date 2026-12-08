// GET /api/bulk-messages/[id] — campaign detail + per-recipient
// delivery status (sent / delivered / read / failed / pending),
// read off the broadcast_recipients rows the broadcast pipeline
// maintains (advanced by Meta's status webhooks).

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getBulkCampaignDelivery } from '@/lib/bulk-messaging/campaign';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;
    const delivery = await getBulkCampaignDelivery(supabase, accountId, id);
    if (!delivery) {
      return NextResponse.json({ error: 'Campaign not found.' }, { status: 404 });
    }
    return NextResponse.json(delivery);
  } catch (error) {
    return toErrorResponse(error);
  }
}
