import { describe, it, expect, vi } from 'vitest'
import { runSmmStatusChecks, type SmmRunnerDb, type SmmRunnerRow } from './runner'
import type { PanelClient } from './panel-api'
import { mapPanelStatus } from './status-mapping'
import { SMM_PROGRESS_UPDATE_TEXT } from './notifications'

const NOW = new Date('2026-12-08T12:00:00Z').getTime()
const RECENT_INBOUND = new Date(NOW - 60 * 60 * 1000).toISOString()
const OLD_INBOUND = new Date(NOW - 25 * 60 * 60 * 1000).toISOString()

function makeRow(overrides: Partial<SmmRunnerRow> = {}): SmmRunnerRow {
  return {
    id: 'manual-1',
    account_id: 'account-1',
    order_id: 'order-1',
    contact_id: 'contact-1',
    conversation_id: 'conv-1',
    service_name: 'TikTok Likes 1K',
    service_link: 'https://www.tiktok.com/@user/video/123',
    service_type: 'tiktok_video',
    status: 'placed',
    panel_order_id: '555',
    last_panel_status: null,
    last_checked_at: null,
    last_progress_notified_at: null,
    completion_notified_at: null,
    created_at: new Date(NOW - 24 * 60 * 60 * 1000).toISOString(),
    updated_at: new Date(NOW - 24 * 60 * 60 * 1000).toISOString(),
    ...overrides,
  }
}

function makeDb(rows: SmmRunnerRow[], overrides: Partial<SmmRunnerDb> = {}): SmmRunnerDb {
  const updates: Array<{ id: string; patch: unknown }> = []
  const checks: unknown[] = []
  const db: SmmRunnerDb = {
    listActiveManualOrders: vi.fn(async () => rows),
    getLatestInboundAt: vi.fn(async () => RECENT_INBOUND),
    getContact: vi.fn(async () => ({ is_blocked: false })),
    getAiConfig: vi.fn(async () => ({ is_active: true, auto_reply_enabled: true })),
    getConversationFlags: vi.fn(async () => ({
      ai_autoreply_disabled: false,
      ai_autoreply_override: false,
      assigned_agent_id: null,
    })),
    getAccountOwnerUserId: vi.fn(async () => 'owner-1'),
    updateManualOrder: vi.fn(async (id: string, patch: unknown) => {
      updates.push({ id, patch })
    }),
    insertStatusCheck: vi.fn(async (row: unknown) => {
      checks.push(row)
    }),
    ...overrides,
  }
  ;(db as unknown as { _updates: unknown[]; _checks: unknown[] })._updates = updates
  ;(db as unknown as { _updates: unknown[]; _checks: unknown[] })._checks = checks
  return db
}

function clientFor(rawStatus: string): PanelClient {
  return {
    checkStatus: vi.fn(async () => ({
      configured: true,
      // The real client maps the raw panel string first (panel-api);
      // the runner consumes the mapped status.
      status: mapPanelStatus(rawStatus),
      rawStatus,
    })),
  }
}

const SENDER = vi.fn(async () => ({ whatsapp_message_id: 'wamid-1' }))

describe('runSmmStatusChecks', () => {
  it('records the panel status and sends nothing while Pending', async () => {
    const db = makeDb([makeRow()])
    const summary = await runSmmStatusChecks(
      db,
      SENDER,
      () => clientFor('Pending'),
      NOW,
    )
    expect(summary.checked).toBe(1)
    expect(summary.sent).toBe(0)
    expect(SENDER).not.toHaveBeenCalled()
    const updates = (db as unknown as { _updates: Array<{ patch: { status: string } }> })._updates
    expect(updates[0].patch.status).toBe('pending')
  })

  it('sends a progress update when In Progress and due (1–2h cadence)', async () => {
    const db = makeDb([makeRow({ status: 'pending' })])
    const summary = await runSmmStatusChecks(
      db,
      SENDER,
      () => clientFor('In progress'),
      NOW,
    )
    expect(summary.sent).toBe(1)
    expect(SENDER).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('In Progress hai') }),
    )
    const updates = (db as unknown as { _updates: Array<{ patch: { status: string; last_progress_notified_at: string } }> })._updates
    expect(updates[0].patch.status).toBe('in_progress')
    expect(updates[0].patch.last_progress_notified_at).toBe(
      new Date(NOW).toISOString(),
    )
  })

  it('does NOT re-send a progress update inside the 1–2h window', async () => {
    const db = makeDb([
      makeRow({
        status: 'in_progress',
        last_progress_notified_at: new Date(NOW - 30 * 60 * 1000).toISOString(),
      }),
    ])
    const summary = await runSmmStatusChecks(
      db,
      SENDER,
      () => clientFor('In progress'),
      NOW,
    )
    expect(summary.sent).toBe(0)
    expect(SENDER).not.toHaveBeenCalled()
  })

  it('sends the completion message IMMEDIATELY when the panel reports Completed', async () => {
    const db = makeDb([makeRow({ status: 'in_progress' })])
    const summary = await runSmmStatusChecks(
      db,
      SENDER,
      () => clientFor('Completed'),
      NOW,
    )
    expect(summary.sent).toBe(1)
    expect(summary.completed).toBe(1)
    expect(SENDER).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining(
          'TikTok Likes 1K order successfully complete ho gaya hai',
        ),
      }),
    )
    const updates = (db as unknown as { _updates: Array<{ patch: { status: string; completion_notified_at: string } }> })._updates
    expect(updates[0].patch.status).toBe('completed')
    expect(updates[0].patch.completion_notified_at).toBe(
      new Date(NOW).toISOString(),
    )
  })

  it('never sends a completion message twice', async () => {
    const db = makeDb([
      makeRow({
        status: 'completed',
        completion_notified_at: new Date(NOW - 60 * 1000).toISOString(),
      }),
    ])
    // A completed row would not be listed as active in production;
    // if it ever is, the guard on completion_notified_at holds.
    const summary = await runSmmStatusChecks(
      db,
      SENDER,
      () => clientFor('Completed'),
      NOW,
    )
    expect(summary.sent).toBe(0)
  })

  it('stops notifying on Partial / Canceled (terminal, no invented message)', async () => {
    for (const raw of ['Partial', 'Canceled']) {
      SENDER.mockClear()
      const db = makeDb([makeRow({ status: 'processing' })])
      const summary = await runSmmStatusChecks(
        db,
        SENDER,
        () => clientFor(raw),
        NOW,
      )
      expect(summary.sent).toBe(0)
      expect(SENDER).not.toHaveBeenCalled()
      const updates = (db as unknown as { _updates: Array<{ patch: { status: string } }> })._updates
      expect(updates[0].patch.status).toBe(raw === 'Partial' ? 'partial' : 'canceled')
    }
  })

  it('queues (never sends) when the 24h window has expired', async () => {
    const db = makeDb([makeRow({ status: 'in_progress' })], {
      getLatestInboundAt: vi.fn(async () => OLD_INBOUND),
    })
    const summary = await runSmmStatusChecks(
      db,
      SENDER,
      () => clientFor('Completed'),
      NOW,
    )
    expect(summary.sent).toBe(0)
    expect(summary.queued).toBe(1)
    expect(SENDER).not.toHaveBeenCalled()
    const checks = (db as unknown as { _checks: Array<{ notified: boolean }> })._checks
    expect(checks[0].notified).toBe(false)
  })

  it('counts notConfigured and leaves the row untouched when no panel config exists', async () => {
    const db = makeDb([makeRow()])
    const summary = await runSmmStatusChecks(db, SENDER, () => null, NOW)
    expect(summary.notConfigured).toBe(1)
    expect(summary.checked).toBe(0)
    expect(SENDER).not.toHaveBeenCalled()
    expect(db.updateManualOrder).not.toHaveBeenCalled()
  })

  it('leaves the queue status alone on an unknown panel status string', async () => {
    const db = makeDb([makeRow({ status: 'processing' })])
    const summary = await runSmmStatusChecks(
      db,
      SENDER,
      () => clientFor('Refunded'),
      NOW,
    )
    expect(summary.checked).toBe(1)
    expect(summary.sent).toBe(0)
    const updates = (db as unknown as { _updates: Array<{ patch: { status: string; last_panel_status: string } }> })._updates
    expect(updates[0].patch.status).toBe('processing')
    expect(updates[0].patch.last_panel_status).toBe('Refunded')
  })

  it('skips the send (but still records the status) for a blocked contact', async () => {
    const db = makeDb([makeRow({ status: 'in_progress' })], {
      getContact: vi.fn(async () => ({ is_blocked: true })),
    })
    const summary = await runSmmStatusChecks(
      db,
      SENDER,
      () => clientFor('Completed'),
      NOW,
    )
    expect(summary.sent).toBe(0)
    expect(summary.skipped).toBe(1)
    expect(SENDER).not.toHaveBeenCalled()
    const updates = (db as unknown as { _updates: Array<{ patch: { status: string } }> })._updates
    expect(updates[0].patch.status).toBe('completed')
  })

  it('retries on the next tick when the panel call throws', async () => {
    const db = makeDb([makeRow()])
    const failing: PanelClient = {
      checkStatus: vi.fn(async () => {
        throw new Error('panel down')
      }),
    }
    const summary = await runSmmStatusChecks(db, SENDER, () => failing, NOW)
    expect(summary.checked).toBe(0)
    expect(summary.skipped).toBe(1)
    expect(db.updateManualOrder).not.toHaveBeenCalled()
    expect(db.insertStatusCheck).not.toHaveBeenCalled()
  })

  it('still sends the progress update with the plain text when the service name is unknown', async () => {
    const db = makeDb([makeRow({ service_name: null })])
    await runSmmStatusChecks(db, SENDER, () => clientFor('Processing'), NOW)
    expect(SENDER).toHaveBeenCalledWith(
      expect.objectContaining({ text: SMM_PROGRESS_UPDATE_TEXT }),
    )
  })

  it('picks up a manually created entry exactly like an auto-queued one', async () => {
    // The shape POST /api/smm/manual-orders inserts for the user's
    // case: link sent before payment, panel order placed by hand
    // (panel Order ID 1785119), status `placed`. The runner only
    // reads placed/pending/in_progress/processing rows with a panel
    // Order ID (listActiveManualOrders), so a manual row is
    // indistinguishable from an auto-queued one once saved.
    SENDER.mockClear()
    const manualRow = makeRow({
      id: 'manual-manual-add',
      order_id: 'order-manual',
      service_link: 'https://vt.tiktok.com/ZSG1WXQKD/',
      service_type: 'tiktok_video',
      service_name: 'Cheapest TikTok 1000 View',
      status: 'placed',
      panel_order_id: '1785119',
    })
    const db = makeDb([manualRow])
    const summary = await runSmmStatusChecks(
      db,
      SENDER,
      () => clientFor('In progress'),
      NOW,
    )
    expect(summary.checked).toBe(1)
    expect(summary.sent).toBe(1)
    expect(SENDER).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: expect.stringContaining('In Progress hai'),
      }),
    )
    const updates = (db as unknown as { _updates: Array<{ id: string; patch: { status: string } }> })._updates
    expect(updates[0].id).toBe('manual-manual-add')
    expect(updates[0].patch.status).toBe('in_progress')
    const checks = (db as unknown as { _checks: Array<{ manual_order_id: string; panel_order_id: string }> })._checks
    expect(checks[0].manual_order_id).toBe('manual-manual-add')
    expect(checks[0].panel_order_id).toBe('1785119')
  })
})
