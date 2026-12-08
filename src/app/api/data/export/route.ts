import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  contactsToCsv,
  exportFileName,
  ordersToCsv,
  parseExportType,
} from '@/lib/data/exports';
import { fetchAllPages } from '@/lib/supabase/paged-query';

/**
 * GET /api/data/export?type=orders|contacts — download the
 * account's orders or contacts as CSV. CSV only: no xlsx library
 * is installed in this repo, so Excel output is not offered.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const type = parseExportType(
      new URL(request.url).searchParams.get('type')
    );
    if (!type) {
      return Response.json(
        { error: 'query param type must be orders or contacts' },
        { status: 400 }
      );
    }

    let csv: string;
    if (type === 'orders') {
      const orders = await fetchAllPages((from, to) =>
        supabase
          .from('orders')
          .select(
            'id, created_at, service_name, service_category, quantity, unit_price_rs, total_rs, status, contact_id'
          )
          .eq('account_id', accountId)
          .order('created_at', { ascending: false })
          .range(from, to)
      );
      csv = ordersToCsv(orders);
    } else {
      const contacts = await fetchAllPages((from, to) =>
        supabase
          .from('contacts')
          .select('id, name, phone, email, company, created_at')
          .eq('account_id', accountId)
          .order('created_at', { ascending: false })
          .range(from, to)
      );
      csv = contactsToCsv(contacts);
    }

    return new Response(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${exportFileName(type)}"`,
      },
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
