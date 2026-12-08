import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { fetchPanelBalance, PanelApiError } from '@/lib/smm/panel-api';
import { loadSmmSettings, toPanelConfig } from '@/lib/smm/settings';

/**
 * POST /api/smm/settings/test — verify the saved panel config
 * with a READ-ONLY `balance` call (changes nothing on the panel).
 *
 * Response: { ok: true, configured: true, balance, currency } on
 * success; { ok: false, configured, error } when the panel cannot
 * be reached or rejects the key (e.g. "panel error: Invalid API
 * key."). The API key is NEVER returned, printed, or logged.
 * When nothing is configured yet, returns { ok: false,
 * configured: false } without calling the panel.
 */
export async function POST() {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const settings = await loadSmmSettings(supabase, accountId);
    const config = toPanelConfig(settings);
    if (!config) {
      return NextResponse.json({ ok: false, configured: false });
    }
    try {
      const result = await fetchPanelBalance(config);
      return NextResponse.json({
        ok: true,
        configured: true,
        balance: result.balance,
        currency: result.currency,
      });
    } catch (err) {
      if (err instanceof PanelApiError) {
        return NextResponse.json({
          ok: false,
          configured: true,
          error: err.message,
        });
      }
      throw err;
    }
  } catch (error) {
    return toErrorResponse(error);
  }
}
