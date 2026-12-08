// ============================================================
// Deals API (Feature 8).
//
//   GET  /api/deals — list deals (newest first)
//   POST /api/deals — create a deal
//        Body: { title, description, service_name,
//                service_category?, price_rs (null allowed),
//                template_name, template_language?,
//                image_urls?, video_urls?, voice_url?, buttons?,
//                auto_send? }
//        The price is validated server-side against the verified
//        store price list — never invented.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMissingTableError } from '@/lib/sales/db';
import { createDeal, DealError, type DealCreateInput } from '@/lib/deals/service';

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { data, error } = await supabase
      .from('marketing_deals')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) {
      if (isMissingTableError(error)) return NextResponse.json({ deals: [] });
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    return NextResponse.json({ deals: data ?? [] });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
    }
    const strArray = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    const input: DealCreateInput = {
      title: typeof body.title === 'string' ? body.title : '',
      description: typeof body.description === 'string' ? body.description : '',
      serviceName: typeof body.service_name === 'string' ? body.service_name : '',
      serviceCategory: typeof body.service_category === 'string' ? body.service_category : '',
      priceRs:
        typeof body.price_rs === 'number' && Number.isFinite(body.price_rs) ? body.price_rs : null,
      templateName: typeof body.template_name === 'string' ? body.template_name : '',
      templateLanguage: typeof body.template_language === 'string' ? body.template_language : null,
      imageUrls: strArray(body.image_urls),
      videoUrls: strArray(body.video_urls),
      voiceUrl: typeof body.voice_url === 'string' ? body.voice_url : null,
      buttons: Array.isArray(body.buttons)
        ? (body.buttons as { label?: unknown; url?: unknown }[])
            .filter((b) => b && typeof b === 'object')
            .map((b) => ({ label: String(b.label ?? ''), url: String(b.url ?? '') }))
        : [],
      autoSend: body.auto_send === true,
    };
    const created = await createDeal(supabase, accountId, input);
    return NextResponse.json({ deal_id: created.id, ...created }, { status: 201 });
  } catch (error) {
    if (error instanceof DealError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    return toErrorResponse(error);
  }
}
