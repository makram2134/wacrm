/**
 * SMM status-check runner (Feature 9) — the cron-side orchestration.
 *
 * One tick (GET /api/smm/status/run-due, added to the cron pinger
 * by the parent) checks every active manual order that has a saved
 * panel Order ID against the panel API:
 *
 *   - panel status recorded (raw + mapped) in `smm_status_checks`
 *     and on the queue row (`last_panel_status`, `last_checked_at`);
 *   - Completed → the completion message is sent IMMEDIATELY on
 *     this tick, never held for the next scheduled update;
 *   - In Progress / Processing → a reassuring update every 1–2h
 *     (90 min cadence, see notifications.ts);
 *   - Pending → recorded, no message yet;
 *   - Partial / Canceled → terminal; notifications stop, no
 *     message is invented for these (the agent handles them);
 *   - an unknown panel status string is recorded raw and leaves
 *     the queue status alone.
 *
 * 24-hour window: notifications are free-form customer-service
 * messages, so they go out ONLY inside the 24h window (same
 * `isWithinWindow` check as the follow-up runner). Outside the
 * window the notification is counted as `queued` — never sent
 * free-form, never silently dropped. An approved template would be
 * needed to reach the customer then; the only follow-up template
 * (ah_vision_followup_reminder) is still PENDING at Meta, so
 * `queued` is the expected outcome outside the window.
 *
 * Blocked contacts and AI-off chats are skipped (status is still
 * recorded). A send that throws while the window is open leaves
 * the notification unsent so the next tick retries; the window
 * bounds the retries.
 *
 * All database access goes through the `SmmRunnerDb` port so this
 * module is unit-testable with a fake (runner.test.ts). The real
 * Supabase implementation lives below; the cron route wires it
 * together with `engineSendText` and a panel client built from the
 * account's saved settings.
 */

import { isWithinWindow } from '@/lib/follow-ups/eligibility'
import { isAiOnForConversation } from '@/lib/follow-ups/runner'
import {
  buildCompletedText,
  buildProgressUpdateText,
  isProgressUpdateDue,
} from './notifications'
import type { PanelClient } from './panel-api'
import type { ManualOrder, SmmPanelStatus } from './types'

export const SMM_RUN_BUDGET = 50

/** Queue rows the runner acts on: placed + a saved panel Order ID. */
export interface SmmRunnerRow extends ManualOrder {
  panel_order_id: string
}

export interface SmmRunnerDb {
  /** Active queue rows with a panel Order ID, oldest check first. */
  listActiveManualOrders(limit: number): Promise<SmmRunnerRow[]>
  getLatestInboundAt(conversationId: string): Promise<string | null>
  getContact(contactId: string): Promise<{ is_blocked: boolean } | null>
  getAiConfig(
    accountId: string,
  ): Promise<{ is_active: boolean; auto_reply_enabled: boolean } | null>
  getConversationFlags(
    conversationId: string,
  ): Promise<{
    ai_autoreply_disabled: boolean
    ai_autoreply_override: boolean
    assigned_agent_id: string | null
  } | null>
  getAccountOwnerUserId(accountId: string): Promise<string | null>
  updateManualOrder(
    id: string,
    patch: Partial<
      Pick<
        ManualOrder,
        | 'status'
        | 'last_panel_status'
        | 'last_checked_at'
        | 'last_progress_notified_at'
        | 'completion_notified_at'
      >
    >,
  ): Promise<void>
  insertStatusCheck(row: {
    account_id: string
    manual_order_id: string
    panel_order_id: string
    raw_status: string | null
    mapped_status: SmmPanelStatus | null
    notified: boolean
  }): Promise<void>
}

export type SmmSender = (args: {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  text: string
}) => Promise<{ whatsapp_message_id: string }>

export interface SmmRunSummary {
  checked: number
  statusChanged: number
  sent: number
  queued: number
  skipped: number
  notConfigured: number
  sendErrors: number
  completed: number
}

export async function runSmmStatusChecks(
  db: SmmRunnerDb,
  sender: SmmSender,
  /** Per-account panel client; null when the account has no panel
   *  config (status checking stays "not configured"). */
  loadPanelClient: (accountId: string) => PanelClient | null,
  now: number = Date.now(),
): Promise<SmmRunSummary> {
  const summary: SmmRunSummary = {
    checked: 0,
    statusChanged: 0,
    sent: 0,
    queued: 0,
    skipped: 0,
    notConfigured: 0,
    sendErrors: 0,
    completed: 0,
  }
  const rows = await db.listActiveManualOrders(SMM_RUN_BUDGET)
  for (const row of rows) {
    const client = loadPanelClient(row.account_id)
    if (!client) {
      // No panel config for this account — leave the row untouched
      // and count it; the manual workflow does not depend on the API.
      summary.notConfigured += 1
      continue
    }

    let check: Awaited<ReturnType<PanelClient['checkStatus']>>
    try {
      check = await client.checkStatus(row.panel_order_id)
    } catch (err) {
      // Panel unreachable / panel error: never mark the order, never
      // notify — the next tick retries. Count and move on.
      console.error(
        `[smm] status check failed for manual order ${row.id}:`,
        err,
      )
      summary.skipped += 1
      continue
    }
    if (!check.configured) {
      summary.notConfigured += 1
      continue
    }

    summary.checked += 1
    const mapped = check.status === 'unknown' ? null : check.status
    const nowIso = new Date(now).toISOString()

    // The queue status follows the panel — except an unknown panel
    // string, which leaves it alone (never invent a status).
    const nextStatus: ManualOrder['status'] =
      mapped && mapped !== row.status ? mapped : row.status
    if (nextStatus !== row.status) summary.statusChanged += 1
    if (mapped === 'completed') summary.completed += 1

    // Decide the notification BEFORE writing the check row, so the
    // `notified` flag on the log is accurate.
    let notified = false
    let notifyKind: 'completed' | 'progress' | null = null
    if (mapped === 'completed' && !row.completion_notified_at) {
      notifyKind = 'completed'
    } else if (
      (mapped === 'in_progress' || mapped === 'processing') &&
      isProgressUpdateDue(row.last_progress_notified_at, now)
    ) {
      notifyKind = 'progress'
    }

    if (notifyKind) {
      const [contact, aiConfig, conv, lastInboundAt] = await Promise.all([
        db.getContact(row.contact_id),
        db.getAiConfig(row.account_id),
        row.conversation_id
          ? db.getConversationFlags(row.conversation_id)
          : Promise.resolve(null),
        row.conversation_id
          ? db.getLatestInboundAt(row.conversation_id)
          : Promise.resolve(null),
      ])
      const aiOn =
        conv !== null && isAiOnForConversation(aiConfig, conv)
      if (contact?.is_blocked === true || !aiOn) {
        summary.skipped += 1
      } else if (!isWithinWindow(lastInboundAt, now)) {
        // Window expired and no approved SMM template exists — queue,
        // never send free-form text outside the window.
        summary.queued += 1
      } else {
        const ownerUserId =
          (await db.getAccountOwnerUserId(row.account_id)) ?? ''
        const text =
          notifyKind === 'completed'
            ? buildCompletedText(row.service_name)
            : buildProgressUpdateText(row.service_name)
        try {
          await sender({
            accountId: row.account_id,
            userId: ownerUserId,
            conversationId: row.conversation_id ?? '',
            contactId: row.contact_id,
            text,
          })
          notified = true
          summary.sent += 1
        } catch (err) {
          // Send failed while the window is open: leave the
          // notification unsent so the next tick retries.
          console.error('[smm] notification send failed, will retry:', err)
          summary.sendErrors += 1
        }
      }
    }

    const patch: Parameters<SmmRunnerDb['updateManualOrder']>[1] = {
      status: nextStatus,
      last_panel_status: check.rawStatus,
      last_checked_at: nowIso,
    }
    if (notified && notifyKind === 'completed') {
      patch.completion_notified_at = nowIso
    } else if (notified && notifyKind === 'progress') {
      patch.last_progress_notified_at = nowIso
    }
    await db.updateManualOrder(row.id, patch)
    await db.insertStatusCheck({
      account_id: row.account_id,
      manual_order_id: row.id,
      panel_order_id: row.panel_order_id,
      raw_status: check.rawStatus,
      mapped_status: mapped,
      notified,
    })
  }
  return summary
}

/**
 * Supabase adapter for the runner DB port. `admin` is the cron
 * route's service-role client.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createSupabaseSmmRunnerDb(admin: any): SmmRunnerDb {
  return {
    async listActiveManualOrders(limit: number) {
      const { data, error } = await admin
        .from('manual_orders')
        .select('*')
        .in('status', ['placed', 'pending', 'in_progress', 'processing'])
        .not('panel_order_id', 'is', null)
        .order('last_checked_at', { ascending: true, nullsFirst: true })
        .order('created_at', { ascending: true })
        .limit(limit)
      if (error || !data) return []
      return (data as SmmRunnerRow[]).filter(
        (row) => row.panel_order_id,
      )
    },
    async getLatestInboundAt(conversationId: string) {
      const { data, error } = await admin
        .from('messages')
        .select('created_at')
        .eq('conversation_id', conversationId)
        .eq('sender_type', 'customer')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (error || !data) return null
      return (data as { created_at: string }).created_at ?? null
    },
    async getContact(contactId: string) {
      const { data, error } = await admin
        .from('contacts')
        .select('is_blocked')
        .eq('id', contactId)
        .maybeSingle()
      if (error || !data) return null
      return { is_blocked: (data as { is_blocked?: boolean }).is_blocked === true }
    },
    async getAiConfig(accountId: string) {
      const { data, error } = await admin
        .from('ai_configs')
        .select('is_active, auto_reply_enabled')
        .eq('account_id', accountId)
        .maybeSingle()
      if (error || !data) return null
      return data as { is_active: boolean; auto_reply_enabled: boolean }
    },
    async getConversationFlags(conversationId: string) {
      const { data, error } = await admin
        .from('conversations')
        .select('ai_autoreply_disabled, ai_autoreply_override, assigned_agent_id')
        .eq('id', conversationId)
        .maybeSingle()
      if (error || !data) return null
      return data as {
        ai_autoreply_disabled: boolean
        ai_autoreply_override: boolean
        assigned_agent_id: string | null
      }
    },
    async getAccountOwnerUserId(accountId: string) {
      const { data, error } = await admin
        .from('profiles')
        .select('id')
        .eq('account_id', accountId)
        .eq('account_role', 'owner')
        .limit(1)
        .maybeSingle()
      if (error || !data) return null
      return (data as { id: string }).id ?? null
    },
    async updateManualOrder(id: string, patch) {
      const { error } = await admin
        .from('manual_orders')
        .update({ ...patch, updated_at: new Date().toISOString() })
        .eq('id', id)
      if (error) throw new Error(error.message)
    },
    async insertStatusCheck(row) {
      const { error } = await admin.from('smm_status_checks').insert({
        ...row,
        checked_at: new Date().toISOString(),
      })
      if (error) throw new Error(error.message)
    },
  }
}
