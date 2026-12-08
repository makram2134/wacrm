import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { engineSendText } from '@/lib/flows/meta-send'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import {
  createSupabaseSmmRunnerDb,
  runSmmStatusChecks,
} from '@/lib/smm/runner'
import { createPanelClient, type PanelClient } from '@/lib/smm/panel-api'
import { loadSmmSettings, toPanelConfig } from '@/lib/smm/settings'

/**
 * GET /api/smm/status/run-due — one cron tick of SMM panel status
 * checks.
 *
 * Meant to be hit on a schedule (the external pinger) — requires
 * the shared secret via the `x-cron-secret` header to match
 * `AUTOMATION_CRON_SECRET`, the same secret as the follow-ups /
 * broadcasts / automations / flows crons. ADD THIS URL TO THE
 * CRON PINGER alongside /api/follow-ups/run-due.
 *
 * Each tick checks every active manual order with a saved panel
 * Order ID against the panel API (standard SMM-panel format:
 * action=status&order=<id>), records the status, and sends the AI
 * customer notifications: progress updates every 1–2h while In
 * Progress / Processing, the completion message IMMEDIATELY when
 * the panel reports Completed. Notifications stop at terminal
 * statuses and are never sent free-form outside the 24h
 * customer-service window (they are queued instead — no approved
 * SMM template exists yet).
 *
 * Accounts without a saved panel config are counted as
 * `notConfigured` and left untouched — the manual workflow does
 * not depend on the API.
 */
export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  const supplied = request.headers.get('x-cron-secret') ?? ''
  const suppliedBuf = Buffer.from(supplied)
  const expectedBuf = Buffer.from(expected)
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const admin = supabaseAdmin()
    const db = createSupabaseSmmRunnerDb(admin)
    // Per-account panel clients, built lazily and cached for the tick.
    // Configs are pre-loaded below, so this only reads the cache.
    const clientCache = new Map<string, PanelClient | null>()
    const loadPanelClient = (accountId: string): PanelClient | null =>
      clientCache.get(accountId) ?? null

    // Pre-load configs for every account with an active manual
    // order, so loadPanelClient can answer synchronously.
    const activeRows = await db.listActiveManualOrders(50)
    const accountIds = [...new Set(activeRows.map((r) => r.account_id))]
    await Promise.all(
      accountIds.map(async (accountId) => {
        try {
          const settings = await loadSmmSettings(admin, accountId)
          const config = toPanelConfig(settings)
          clientCache.set(accountId, config ? createPanelClient(config) : null)
        } catch (err) {
          console.error('[smm run-due] settings load failed:', err)
          clientCache.set(accountId, null)
        }
      }),
    )

    const summary = await runSmmStatusChecks(
      db,
      (args) => engineSendText(args),
      loadPanelClient,
    )
    return NextResponse.json(summary)
  } catch (err) {
    console.error('[smm run-due] error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 },
    )
  }
}
