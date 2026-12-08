import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getStorePrices } from '@/lib/store-prices';

/**
 * GET /api/orders/prices — the verified store price list the
 * new-order form offers. Same source the server validates orders
 * against (live store list, verified fallback when the fetch
 * fails); the client never invents a price.
 */
export async function GET() {
  try {
    await requireRole('agent');
    const entries = await getStorePrices();
    return NextResponse.json({ prices: entries });
  } catch (error) {
    return toErrorResponse(error);
  }
}
