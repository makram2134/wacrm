// ============================================================
// Bulk messaging API (Feature 7).
//
//   GET  /api/bulk-messages      — list campaigns (newest first)
//   POST /api/bulk-messages      — create + send a bulk campaign
//        Body: { title, description, template_name,
//                template_language?, contact_ids,
//                image_urls?, voice_url?, buttons? }
//        The broadcast is persisted synchronously; the Meta fan-out
//        runs in after() via the shared broadcast pipeline.
//        Response includes the guard outcome (skipped counts) and
//        says plainly when a voice note was stored, not sent.
// ============================================================

import { after, NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { deliverBroadcast } from '@/lib/whatsapp/broadcast-core';
import { isMissingTableError } from '@/lib/sales/db';
import {
  createBulkCampaign,
  BulkCampaignError,
} from '@/lib/bulk-messaging/campaign';
import type { BulkCampaignInput } from '@/lib/bulk-messaging/guards';

export const maxDuration = 60;

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { data, error } = await supabase
      .from('bulk_campaigns')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) {
      if (isMissingTableError(error)) return NextResponse.json({ campaigns: [] });
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    return NextResponse.json({ campaigns: data ?? [] });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
    }
    const input: BulkCampaignInput = {
      title: typeof body.title === 'string' ? body.title : '',
      description: typeof body.description === 'string' ? body.description : '',
      templateName: typeof body.template_name === 'string' ? body.template_name : '',
      templateLanguage: typeof body.template_language === 'string' ? body.template_language : null,
      contactIds: Array.isArray(body.contact_ids)
        ? body.contact_ids.filter((v): v is string => typeof v === 'string')
        : [],
      imageUrls: Array.isArray(body.image_urls)
        ? body.image_urls.filter((v): v is string => typeof v === 'string')
        : [],
      voiceUrl: typeof body.voice_url === 'string' ? body.voice_url : null,
      buttons: Array.isArray(body.buttons)
        ? (body.buttons as { label?: unknown; url?: unknown }[])
            .filter((b) => b && typeof b === 'object')
            .map((b) => ({ label: String(b.label ?? ''), url: String(b.url ?? '') }))
        : [],
    };
    const created = await createBulkCampaign(supabase, accountId, userId, input);
    after(() => deliverBroadcast(supabase, created.plan));
    return NextResponse.json(
      {
        campaign_id: created.campaignId,
        campaign_recorded: created.campaignRecorded,
        broadcast_id: created.broadcastId,
        status: 'sending',
        sendable: created.sendable,
        skipped: created.skipped,
        voice_note_stored_not_sent: created.voiceNoteStoredNotSent,
      },
      { status: 202 },
    );
  } catch (error) {
    if (error instanceof BulkCampaignError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    return toErrorResponse(error);
  }
}
