import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { resolveAudienceContacts, type AudienceConfig } from '@/lib/broadcast-audience'
import { normalizeKey } from '@/lib/contacts/dedupe'
import { fetchAllPages } from '@/lib/supabase/paged-query'
import { decrypt } from '@/lib/whatsapp/encryption'
import { sendTemplateMessage } from '@/lib/whatsapp/meta-api'
import { resolveTemplateRow } from '@/lib/whatsapp/template-body'
import {
  sanitizePhoneForMeta,
  isValidE164,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils'
import type { Contact, MessageTemplate } from '@/types'

/**
 * Server-side runner for scheduled broadcasts.
 *
 * The wizard only sends from the browser tab (see
 * `use-broadcast-sending`), and `broadcasts.scheduled_at` existed
 * with no writer and no reader. This module closes the loop:
 *
 *   1. claim due `scheduled` rows (status → `sending`, plus a
 *      5-minute delivery lease — the same lease the wizard uses,
 *      so a browser tab and this runner can never send the same
 *      broadcast at once);
 *   2. resolve the audience + per-recipient template params exactly
 *      like the wizard does, then send via the official
 *      template-message path (`sendTemplateMessage`);
 *   3. resume `sending` rows whose lease lapsed (a tab that went
 *      away mid-send), reading the stored `template_params` back so
 *      a resume sends identical values.
 *
 * One invocation is budgeted (50 s / 200 recipients): a large
 * campaign spans several cron ticks instead of blowing the
 * serverless time limit, and `continued: true` in the summary says
 * work remains. No new secrets — callers authenticate with the
 * same `AUTOMATION_CRON_SECRET` as the automations/flows crons.
 *
 * Billing prerequisite (not touched here): template messages are
 * billed per conversation, so the WABA needs a payment method or
 * Meta rejects the sends.
 */

const SEND_BATCH_SIZE = 10
/** Pause between batches when the schedule doesn't say otherwise. */
const DEFAULT_INTERVAL_SECONDS = 5
const MIN_INTERVAL_SECONDS = 1
const MAX_INTERVAL_SECONDS = 3600
/** Per-invocation budget so a cron tick never outruns the platform. */
const MAX_RUN_MS = 50_000
const MAX_RECIPIENTS_PER_RUN = 200
const INSERT_BATCH_SIZE = 200

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface ScheduledConfig {
  intervalSeconds?: number
  headerMediaUrl?: string | null
}

type ScheduledAudience = AudienceConfig & {
  csvContacts?: { phone: string; name?: string }[]
  schedule?: ScheduledConfig
}

interface BroadcastRow {
  id: string
  account_id: string
  user_id: string
  name: string
  template_name: string
  template_language: string
  template_variables: Record<string, VariableMapping> | null
  audience_filter: ScheduledAudience | null
  scheduled_at: string | null
  status: string
}

interface RecipientRow {
  id: string
  contact_id: string
  status: string
  template_params: unknown
  contact?: { phone?: string | null } | null
}

/** Same shape as the wizard's VariableMapping (use-broadcast-sending). */
type VariableMapping =
  | { type: 'static'; value: string }
  | { type: 'field'; value: string }
  | { type: 'custom_field'; value: string }

/**
 * Per-contact resolution of template placeholders — mirrors
 * `resolveVariables` in use-broadcast-sending so a scheduled send
 * and a manual send produce identical messages.
 */
function resolveVariables(
  variables: Record<string, VariableMapping>,
  contact: Contact,
  customValues?: Map<string, string>,
): string[] {
  const keys = Object.keys(variables).sort((a, b) => {
    const an = Number(a)
    const bn = Number(b)
    if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn
    return a.localeCompare(b)
  })
  return keys.map((key) => {
    const v = variables[key]
    if (v.type === 'static') return v.value
    if (v.type === 'field') {
      const fieldMap: Record<string, string | undefined> = {
        name: contact.name,
        phone: contact.phone,
        email: contact.email,
        company: contact.company,
      }
      return fieldMap[v.value] ?? ''
    }
    return customValues?.get(v.value) ?? ''
  })
}

async function fetchCustomValueIndex(
  db: SupabaseClient,
  contactIds: string[],
): Promise<Map<string, Map<string, string>>> {
  const index = new Map<string, Map<string, string>>()
  if (contactIds.length === 0) return index
  const { data } = await db
    .from('contact_custom_values')
    .select('contact_id, custom_field_id, value')
    .in('contact_id', contactIds)
  for (const row of (data ?? []) as {
    contact_id: string
    custom_field_id: string
    value: string | null
  }[]) {
    const bucket = index.get(row.contact_id) ?? new Map<string, string>()
    bucket.set(row.custom_field_id, row.value ?? '')
    index.set(row.contact_id, bucket)
  }
  return index
}

/**
 * CSV rows arrive as raw phone/name pairs; broadcast_recipients FKs
 * contacts.id, so look each number up in the account and insert the
 * missing ones — the server-side twin of the wizard's
 * `upsertCsvContacts`. Matching is on the normalized number, the
 * same key as the DB's UNIQUE (account_id, phone_normalized) index.
 */
async function upsertCsvContacts(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  rows: { phone: string; name?: string }[],
): Promise<Contact[]> {
  if (rows.length === 0) return []
  const uniqueByKey = new Map<string, { phone: string; name?: string }>()
  for (const row of rows) {
    const key = normalizeKey(row.phone)
    if (key && !uniqueByKey.has(key)) uniqueByKey.set(key, row)
  }
  const keys = [...uniqueByKey.keys()]
  const { data: existing } = await db
    .from('contacts')
    .select('*')
    .eq('account_id', accountId)
    .in('phone_normalized', keys)
  const byKey = new Map<string, Contact>()
  for (const c of (existing ?? []) as Contact[]) {
    const key = normalizeKey(c.phone ?? '')
    if (key) byKey.set(key, c)
  }
  const missing = keys
    .filter((k) => !byKey.has(k))
    .map((k) => uniqueByKey.get(k)!)
    .map((row) => ({
      user_id: userId,
      account_id: accountId,
      phone: row.phone,
      name: row.name ?? null,
    }))
  for (let i = 0; i < missing.length; i += INSERT_BATCH_SIZE) {
    const { data: inserted, error } = await db
      .from('contacts')
      .insert(missing.slice(i, i + INSERT_BATCH_SIZE))
      .select()
    if (error) throw new Error(`Failed to create contacts: ${error.message}`)
    for (const c of (inserted ?? []) as Contact[]) {
      const key = normalizeKey(c.phone ?? '')
      if (key) byKey.set(key, c)
    }
  }
  return keys.map((k) => byKey.get(k)).filter((c): c is Contact => Boolean(c))
}

export interface ScheduledRunResult {
  broadcastId: string
  name: string
  status: 'sent' | 'failed' | 'sending'
  sent: number
  failed: number
  /** True when pending recipients remain for a later tick. */
  continued: boolean
}

export interface RunDueSummary {
  processed: number
  sent: number
  failed: number
  continued: boolean
  broadcasts: ScheduledRunResult[]
}

/**
 * Claim one broadcast for this run: flip it to `sending` and hold a
 * 5-minute delivery lease in the same UPDATE, so two concurrent
 * invocations (or a browser tab) can't both own it. Returns the
 * claimed row, or null when someone else holds it.
 */
async function claimBroadcast(
  db: SupabaseClient,
  id: string,
  fromScheduled: boolean,
): Promise<BroadcastRow | null> {
  const leaseUntil = new Date(Date.now() + 5 * 60_000).toISOString()
  const query = db
    .from('broadcasts')
    .update({ status: 'sending', delivery_lease_until: leaseUntil })
    .eq('id', id)
  if (fromScheduled) {
    query.eq('status', 'scheduled')
  } else {
    query
      .eq('status', 'sending')
      .or(`delivery_lease_until.is.null,delivery_lease_until.lt.${new Date().toISOString()}`)
  }
  const { data, error } = await query.select().single()
  if (error || !data) return null
  return data as BroadcastRow
}

async function renewLease(db: SupabaseClient, id: string): Promise<void> {
  await db
    .from('broadcasts')
    .update({ delivery_lease_until: new Date(Date.now() + 5 * 60_000).toISOString() })
    .eq('id', id)
}

async function failBroadcast(
  db: SupabaseClient,
  id: string,
  errorMessage: string,
): Promise<void> {
  await db
    .from('broadcasts')
    .update({
      status: 'failed',
      delivery_lease_until: null,
    })
    .eq('id', id)
  console.error(`[broadcast run-due] broadcast ${id} failed:`, errorMessage)
}

async function processBroadcast(
  db: SupabaseClient,
  broadcast: BroadcastRow,
  deadline: number,
  budget: { remaining: number },
): Promise<ScheduledRunResult> {
  const audience = broadcast.audience_filter
  if (!audience) {
    await failBroadcast(db, broadcast.id, 'missing audience config')
    return { broadcastId: broadcast.id, name: broadcast.name, status: 'failed', sent: 0, failed: 0, continued: false }
  }
  const intervalSeconds = Math.min(
    MAX_INTERVAL_SECONDS,
    Math.max(MIN_INTERVAL_SECONDS, Math.floor(audience.schedule?.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS) || DEFAULT_INTERVAL_SECONDS),
  )
  const headerMediaUrl = audience.schedule?.headerMediaUrl?.trim() || undefined

  // ── Resolve audience + recipients (first run only) ──────────────
  let recipients = await fetchAllPages<RecipientRow>((from, to) =>
    db
      .from('broadcast_recipients')
      .select('*, contact:contacts(*)')
      .eq('broadcast_id', broadcast.id)
      .order('id')
      .range(from, to),
  )
  if (recipients.length === 0) {
    const contacts = await resolveAudienceContacts(db, audience, (rows) =>
      upsertCsvContacts(db, broadcast.account_id, broadcast.user_id, rows),
    )
    if (contacts.length === 0) {
      await failBroadcast(db, broadcast.id, 'no contacts for audience')
      return { broadcastId: broadcast.id, name: broadcast.name, status: 'failed', sent: 0, failed: 0, continued: false }
    }
    const variables = broadcast.template_variables ?? {}
    const customValueIndex = await fetchCustomValueIndex(
      db,
      contacts.map((c) => c.id),
    )
    const recipientRows = contacts.map((contact) => ({
      broadcast_id: broadcast.id,
      contact_id: contact.id,
      status: 'pending' as const,
      template_params: resolveVariables(
        variables,
        contact,
        customValueIndex.get(contact.id),
      ),
    }))
    for (let i = 0; i < recipientRows.length; i += INSERT_BATCH_SIZE) {
      const { error } = await db
        .from('broadcast_recipients')
        .insert(recipientRows.slice(i, i + INSERT_BATCH_SIZE))
      if (error) {
        await failBroadcast(db, broadcast.id, `insert recipients failed: ${error.message}`)
        return { broadcastId: broadcast.id, name: broadcast.name, status: 'failed', sent: 0, failed: 0, continued: false }
      }
    }
    await db
      .from('broadcasts')
      .update({ total_recipients: contacts.length })
      .eq('id', broadcast.id)
    recipients = await fetchAllPages<RecipientRow>((from, to) =>
      db
        .from('broadcast_recipients')
        .select('*, contact:contacts(*)')
        .eq('broadcast_id', broadcast.id)
        .order('id')
        .range(from, to),
    )
  }

  // ── Load WhatsApp config + template ─────────────────────────────
  const { data: config } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', broadcast.account_id)
    .single()
  if (!config) {
    await failBroadcast(db, broadcast.id, 'WhatsApp not configured')
    return { broadcastId: broadcast.id, name: broadcast.name, status: 'failed', sent: 0, failed: 0, continued: false }
  }
  const resolvedTemplate = await resolveTemplateRow(
    db,
    broadcast.account_id,
    broadcast.template_name,
    broadcast.template_language,
  )
  if (resolvedTemplate.malformed) {
    await failBroadcast(db, broadcast.id, 'template is malformed')
    return { broadcastId: broadcast.id, name: broadcast.name, status: 'failed', sent: 0, failed: 0, continued: false }
  }
  const templateRow = resolvedTemplate.row as MessageTemplate | null
  const isMediaHeader =
    templateRow?.header_type === 'image' ||
    templateRow?.header_type === 'video' ||
    templateRow?.header_type === 'document'
  const messageParams =
    isMediaHeader && headerMediaUrl ? { headerMediaUrl } : undefined

  // ── Send pending recipients in batches ──────────────────────────
  const pending = recipients.filter((r) => r.status === 'pending')
  let sent = recipients.filter((r) => r.status === 'sent').length
  let failed = recipients.filter((r) => r.status === 'failed').length
  let continued = false

  for (let i = 0; i < pending.length; i += SEND_BATCH_SIZE) {
    if (Date.now() >= deadline || budget.remaining <= 0) {
      continued = true
      break
    }
    const batch = pending.slice(i, i + SEND_BATCH_SIZE)
    await renewLease(db, broadcast.id)
    for (const recipient of batch) {
      if (Date.now() >= deadline || budget.remaining <= 0) {
        continued = true
        break
      }
      budget.remaining--
      const phone = recipient.contact?.phone
      if (!phone) {
        failed++
        await db
          .from('broadcast_recipients')
          .update({ status: 'failed', error_message: 'No phone on contact' })
          .eq('id', recipient.id)
        continue
      }
      const sanitized = sanitizePhoneForMeta(phone)
      if (!isValidE164(sanitized)) {
        failed++
        await db
          .from('broadcast_recipients')
          .update({ status: 'failed', error_message: 'Invalid phone format' })
          .eq('id', recipient.id)
        continue
      }
      let sentMessageId: string | null = null
      let lastError: string | null = null
      for (const variant of phoneVariants(sanitized)) {
        try {
          const result = await sendTemplateMessage({
            phoneNumberId: config.phone_number_id,
            accessToken: decrypt(config.access_token),
            to: variant,
            templateName: broadcast.template_name,
            language: resolvedTemplate.language,
            template: templateRow ?? undefined,
            messageParams,
            params: Array.isArray(recipient.template_params)
              ? (recipient.template_params as string[])
              : [],
          })
          sentMessageId = result.messageId
          lastError = null
          break
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error'
          if (!isRecipientNotAllowedError(message)) {
            lastError = message
            break
          }
          lastError = message
        }
      }
      if (sentMessageId) {
        sent++
        await db
          .from('broadcast_recipients')
          .update({
            status: 'sent',
            sent_at: new Date().toISOString(),
            whatsapp_message_id: sentMessageId,
            error_message: null,
          })
          .eq('id', recipient.id)
      } else {
        failed++
        console.error(`Failed to send broadcast to ${phone}:`, lastError)
        await db
          .from('broadcast_recipients')
          .update({ status: 'failed', error_message: lastError ?? 'Unknown error' })
          .eq('id', recipient.id)
      }
    }
    if (continued) break
    if (i + SEND_BATCH_SIZE < pending.length) {
      await sleep(intervalSeconds * 1000)
    }
  }

  const total = recipients.length
  if (!continued && sent + failed >= total) {
    const finalStatus = failed === total ? 'failed' : 'sent'
    await db
      .from('broadcasts')
      .update({ status: finalStatus, delivery_lease_until: null })
      .eq('id', broadcast.id)
    return { broadcastId: broadcast.id, name: broadcast.name, status: finalStatus, sent, failed, continued: false }
  }
  // Still pending (budget) — stays `sending` with the lease held so
  // the next tick resumes it.
  return { broadcastId: broadcast.id, name: broadcast.name, status: 'sending', sent, failed, continued }
}

/**
 * Process every due scheduled broadcast plus stale `sending` rows
 * whose lease lapsed. Bounded per invocation — see module docstring.
 */
export async function runDueScheduledBroadcasts(): Promise<RunDueSummary> {
  const db = supabaseAdmin()
  const startedAt = Date.now()
  const deadline = startedAt + MAX_RUN_MS
  const budget = { remaining: MAX_RECIPIENTS_PER_RUN }
  const summary: RunDueSummary = {
    processed: 0,
    sent: 0,
    failed: 0,
    continued: false,
    broadcasts: [],
  }

  const { data: due } = await db
    .from('broadcasts')
    .select('*')
    .eq('status', 'scheduled')
    .lte('scheduled_at', new Date().toISOString())
    .order('scheduled_at', { ascending: true })
    .limit(10)
  const { data: stale } = await db
    .from('broadcasts')
    .select('*')
    .eq('status', 'sending')
    .or(`delivery_lease_until.is.null,delivery_lease_until.lt.${new Date().toISOString()}`)
    .order('updated_at', { ascending: true })
    .limit(10)

  const candidates: { row: BroadcastRow; fromScheduled: boolean }[] = [
    ...((due ?? []) as BroadcastRow[]).map((row) => ({ row, fromScheduled: true })),
    ...((stale ?? []) as BroadcastRow[]).map((row) => ({ row, fromScheduled: false })),
  ]

  for (const { row, fromScheduled } of candidates) {
    if (Date.now() >= deadline || budget.remaining <= 0) {
      summary.continued = true
      break
    }
    const claimed = await claimBroadcast(db, row.id, fromScheduled)
    if (!claimed) continue
    try {
      const result = await processBroadcast(db, claimed, deadline, budget)
      summary.processed++
      summary.sent += result.sent
      summary.failed += result.failed
      if (result.continued) summary.continued = true
      summary.broadcasts.push(result)
    } catch (err) {
      console.error(`[broadcast run-due] broadcast ${row.id} error:`, err)
      await failBroadcast(db, row.id, err instanceof Error ? err.message : 'Unknown error')
      summary.processed++
      summary.broadcasts.push({
        broadcastId: row.id,
        name: row.name,
        status: 'failed',
        sent: 0,
        failed: 0,
        continued: false,
      })
    }
  }

  return summary
}
