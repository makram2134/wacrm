/**
 * Supabase implementation of the FollowUpsDb port (runner.ts).
 *
 * Thin by design — no business rules here, only queries. Every
 * method is a single query; the runner decides what the answers
 * mean. The `orders` table (migration 069, sibling feature) may
 * not exist yet when this runs: `hasActiveOrder` treats a query
 * error as "no orders" and continues with the deals-only check,
 * never crashing the cron tick.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import {
  isOrderStageName,
  isActiveOrderStatus,
} from './eligibility'
import type {
  ConversationCandidate,
  ConversationMessage,
  CustomerMessage,
  FollowUpInsert,
  FollowUpRow,
  FollowUpsDb,
  SalesOrderRow,
} from './runner'

const CONVERSATION_COLUMNS =
  'id, account_id, contact_id, ai_autoreply_disabled, ai_autoreply_override, assigned_agent_id, last_message_at'

function toCandidate(row: Record<string, unknown>): ConversationCandidate {
  return {
    id: row.id as string,
    account_id: row.account_id as string,
    contact_id: row.contact_id as string,
    ai_autoreply_disabled: row.ai_autoreply_disabled === true,
    ai_autoreply_override: row.ai_autoreply_override === true,
    assigned_agent_id: (row.assigned_agent_id as string | null) ?? null,
    last_message_at: (row.last_message_at as string | null) ?? null,
  }
}

function toFollowUpRow(row: Record<string, unknown>): FollowUpRow {
  return {
    id: row.id as string,
    account_id: row.account_id as string,
    conversation_id: row.conversation_id as string,
    contact_id: row.contact_id as string,
    service_name: (row.service_name as string | null) ?? null,
    kind: (row.kind as string | null) ?? null,
    message_text: (row.message_text as string | null) ?? null,
    step: typeof row.step === 'number' ? row.step : null,
    scheduled_for: row.scheduled_for as string,
    status: row.status as string,
    sent_at: (row.sent_at as string | null) ?? null,
    created_at: row.created_at as string,
  }
}

function toConversationMessage(row: Record<string, unknown>): ConversationMessage {
  return {
    id: row.id as string,
    sender_type: row.sender_type as string,
    content_text: (row.content_text as string | null) ?? null,
    created_at: row.created_at as string,
  }
}

/** Orders-table row for the sales scheduler (runner.ts SalesOrderRow). */
function toSalesOrderRow(row: Record<string, unknown>): SalesOrderRow | null {
  // A follow-up needs a conversation to send into; orders without
  // one (e.g. created from the dashboard) can't be recovered here.
  if (typeof row.conversation_id !== 'string' || !row.conversation_id) return null
  return {
    id: row.id as string,
    account_id: row.account_id as string,
    contact_id: row.contact_id as string,
    conversation_id: row.conversation_id,
    service_name: row.service_name as string,
    status: row.status as string,
    payment_proof_message_id: (row.payment_proof_message_id as string | null) ?? null,
    total_rs: Number(row.total_rs ?? 0),
    created_at: row.created_at as string,
  }
}

/**
 * follow_ups column lists. Migration 074 adds `kind` /
 * `message_text`; the Feature-5 fragment adds `step`; until they
 * are applied, selecting them fails with PGRST204 (unknown column
 * in the schema cache) — the fallback list keeps the existing
 * price-question flow working.
 */
const FOLLOW_UP_COLUMNS =
  'id, account_id, conversation_id, contact_id, service_name, kind, message_text, step, scheduled_for, status, sent_at, created_at'
const FOLLOW_UP_COLUMNS_LEGACY =
  'id, account_id, conversation_id, contact_id, service_name, scheduled_for, status, sent_at, created_at'

type FollowUpQueryResult = {
  data: unknown
  error: { code?: string; message?: string } | null
}

/** True when a PostgREST error means "column does not exist yet". */
function isMissingColumnError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false
  if (error.code === 'PGRST204' || error.code === '42703') return true
  return (
    typeof error.message === 'string' &&
    error.message.includes('column') &&
    (error.message.includes('Could not find') || error.message.includes('does not exist'))
  )
}

/**
 * Runs a follow_ups select with the migration-074 columns, falling
 * back to the legacy column list when they don't exist yet.
 */
async function selectFollowUps(
  run: (columns: string) => PromiseLike<FollowUpQueryResult>,
): Promise<FollowUpQueryResult> {
  const first = await run(FOLLOW_UP_COLUMNS)
  if (!first.error || !isMissingColumnError(first.error)) return first
  console.warn(
    '[follow-ups] kind/message_text columns missing (migration 074 not applied yet); reading legacy columns',
  )
  return run(FOLLOW_UP_COLUMNS_LEGACY)
}

export class SupabaseFollowUpsDb implements FollowUpsDb {
  constructor(private readonly db: SupabaseClient = supabaseAdmin()) {}

  async listRecentConversations(sinceIso: string, limit: number): Promise<ConversationCandidate[]> {
    const { data, error } = await this.db
      .from('conversations')
      .select(CONVERSATION_COLUMNS)
      .gte('last_message_at', sinceIso)
      .order('last_message_at', { ascending: true })
      .limit(limit)
    if (error || !data) return []
    return (data as Record<string, unknown>[]).map(toCandidate)
  }

  async getLatestCustomerMessage(conversationId: string): Promise<CustomerMessage | null> {
    const { data, error } = await this.db
      .from('messages')
      .select('id, content_text, created_at')
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'customer')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (error || !data) return null
    return {
      id: (data as Record<string, unknown>).id as string,
      content_text: ((data as Record<string, unknown>).content_text as string | null) ?? null,
      created_at: (data as Record<string, unknown>).created_at as string,
    }
  }

  async getLatestInboundAt(conversationId: string): Promise<string | null> {
    const latest = await this.getLatestCustomerMessage(conversationId)
    return latest?.created_at ?? null
  }

  async getLatestMessage(conversationId: string): Promise<ConversationMessage | null> {
    const { data, error } = await this.db
      .from('messages')
      .select('id, sender_type, content_text, created_at')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (error || !data) return null
    return toConversationMessage(data as Record<string, unknown>)
  }

  async listRecentMessages(
    conversationId: string,
    limit: number,
  ): Promise<ConversationMessage[]> {
    const { data, error } = await this.db
      .from('messages')
      .select('id, sender_type, content_text, created_at')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: false })
      .limit(limit)
    if (error || !data) return []
    return (data as Record<string, unknown>[]).map(toConversationMessage)
  }

  async getContact(contactId: string): Promise<{ is_blocked: boolean } | null> {
    const { data, error } = await this.db
      .from('contacts')
      .select('is_blocked')
      .eq('id', contactId)
      .maybeSingle()
    if (error || !data) return null
    return { is_blocked: (data as { is_blocked?: boolean }).is_blocked === true }
  }

  async getAiConfig(accountId: string): Promise<{ is_active: boolean; auto_reply_enabled: boolean } | null> {
    const { data, error } = await this.db
      .from('ai_configs')
      .select('is_active, auto_reply_enabled')
      .eq('account_id', accountId)
      .maybeSingle()
    if (error || !data) return null
    const row = data as { is_active?: boolean; auto_reply_enabled?: boolean }
    return {
      is_active: row.is_active === true,
      auto_reply_enabled: row.auto_reply_enabled === true,
    }
  }

  async getAccountOwnerUserId(accountId: string): Promise<string | null> {
    const { data, error } = await this.db
      .from('accounts')
      .select('owner_user_id')
      .eq('id', accountId)
      .maybeSingle()
    if (error || !data) return null
    return (data as { owner_user_id?: string | null }).owner_user_id ?? null
  }

  async hasOrderDeal(accountId: string, contactId: string, conversationId: string): Promise<boolean> {
    // Deals carry their stage name on pipeline_stages; a deal in an
    // order stage for this conversation (or, failing that, this
    // contact) means an order already exists.
    const { data, error } = await this.db
      .from('deals')
      .select('id, conversation_id, pipeline_stages(name)')
      .eq('account_id', accountId)
      .or(`conversation_id.eq.${conversationId},contact_id.eq.${contactId}`)
    if (error || !data) return false
    return (data as Record<string, unknown>[]).some((deal) => {
      if (deal.conversation_id && deal.conversation_id !== conversationId) return false
      const stages = deal.pipeline_stages as { name?: string } | { name?: string }[] | null
      const names = Array.isArray(stages) ? stages : stages ? [stages] : []
      return names.some((s) => isOrderStageName(s.name))
    })
  }

  async hasActiveOrder(accountId: string, contactId: string, conversationId: string): Promise<boolean> {
    // Migration 069's `orders` table may not be applied yet. A query
    // error (missing table) means "no orders" — never a crash.
    const { data, error } = await this.db
      .from('orders')
      .select('id, status, conversation_id')
      .eq('account_id', accountId)
      .or(`conversation_id.eq.${conversationId},contact_id.eq.${contactId}`)
    if (error || !data) return false
    return (data as Record<string, unknown>[]).some((order) => {
      if (order.conversation_id && order.conversation_id !== conversationId) return false
      return isActiveOrderStatus(order.status as string)
    })
  }

  async getLatestFollowUp(conversationId: string): Promise<FollowUpRow | null> {
    const { data, error } = await selectFollowUps((columns) =>
      this.db
        .from('follow_ups')
        .select(columns)
        .eq('conversation_id', conversationId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    )
    if (error || !data) return null
    return toFollowUpRow(data as Record<string, unknown>)
  }

  async hasPendingFollowUp(conversationId: string): Promise<boolean> {
    const { data, error } = await this.db
      .from('follow_ups')
      .select('id')
      .eq('conversation_id', conversationId)
      .eq('status', 'pending')
      .limit(1)
      .maybeSingle()
    if (error) return false
    return data != null
  }

  async insertFollowUp(row: FollowUpInsert): Promise<{ id: string } | null> {
    const base = {
      account_id: row.account_id,
      conversation_id: row.conversation_id,
      contact_id: row.contact_id,
      service_name: row.service_name,
      trigger_message_id: row.trigger_message_id,
      scheduled_for: row.scheduled_for,
      status: 'pending',
    }
    // Sales rows (migration 074) carry kind + message_text, and
    // smart-sequence rows (Feature 5) carry kind + message_text +
    // step. When the columns don't exist yet the insert fails with
    // PGRST204 — retry without them so the tick still schedules the
    // reminder as a plain price_question row instead of failing
    // outright. (A sequence row retried this way degrades to a
    // one-shot step-1 reminder — the chain can't advance without
    // the step column, so apply the Feature-5 fragment.)
    if (row.kind !== undefined || row.message_text !== undefined || row.step !== undefined) {
      const first = await this.db
        .from('follow_ups')
        .insert({
          ...base,
          kind: row.kind ?? 'price_question',
          message_text: row.message_text ?? null,
          step: row.step ?? 1,
        })
        .select('id')
        .single()
      if (!first.error && first.data) return { id: (first.data as { id: string }).id }
      if (first.error) {
        // A unique-violation here is the partial index doing its job
        // (another tick scheduled first) — not an error, no retry.
        if ((first.error as { code?: string }).code === '23505') return null
        if (!isMissingColumnError(first.error as { code?: string; message?: string })) {
          return null
        }
        console.warn(
          '[follow-ups] insert with kind/message_text/step failed (migration 074 / Feature-5 fragment not applied yet), retrying without:',
          first.error.message,
        )
      }
    }
    const { data, error } = await this.db
      .from('follow_ups')
      .insert(base)
      .select('id')
      .single()
    // A unique-violation here is the partial index doing its job
    // (another tick scheduled first) — not an error.
    if (error || !data) return null
    return { id: (data as { id: string }).id }
  }

  async listAbandonedOrders(beforeIso: string, limit: number): Promise<SalesOrderRow[]> {
    // Migration 069's `orders` table may not be applied yet. A query
    // error (missing table) means "no abandoned orders" — never a crash.
    const { data, error } = await this.db
      .from('orders')
      .select('id, account_id, contact_id, conversation_id, service_name, status, payment_proof_message_id, total_rs, created_at')
      .eq('status', 'order_placed')
      .is('payment_proof_message_id', null)
      .lt('created_at', beforeIso)
      .order('created_at', { ascending: true })
      .limit(limit)
    if (error || !data) {
      if (error) console.warn('[follow-ups] listAbandonedOrders failed, treating as none:', error.message)
      return []
    }
    return (data as Record<string, unknown>[])
      .map(toSalesOrderRow)
      .filter((row): row is SalesOrderRow => row !== null)
  }

  async listRecentlyDelivered(sinceIso: string, limit: number): Promise<SalesOrderRow[]> {
    const { data, error } = await this.db
      .from('orders')
      .select('id, account_id, contact_id, conversation_id, service_name, status, payment_proof_message_id, total_rs, created_at')
      .eq('status', 'delivered')
      .gte('updated_at', sinceIso)
      .order('updated_at', { ascending: false })
      .limit(limit)
    if (error || !data) {
      if (error) console.warn('[follow-ups] listRecentlyDelivered failed, treating as none:', error.message)
      return []
    }
    return (data as Record<string, unknown>[])
      .map(toSalesOrderRow)
      .filter((row): row is SalesOrderRow => row !== null)
  }

  async listDueFollowUps(nowIso: string, limit: number): Promise<FollowUpRow[]> {
    const { data, error } = await selectFollowUps((columns) =>
      this.db
        .from('follow_ups')
        .select(columns)
        .eq('status', 'pending')
        .lte('scheduled_for', nowIso)
        .order('scheduled_for', { ascending: true })
        .limit(limit),
    )
    if (error || !data) return []
    return (data as Record<string, unknown>[]).map(toFollowUpRow)
  }

  async getFollowUp(id: string): Promise<FollowUpRow | null> {
    const { data, error } = await selectFollowUps((columns) =>
      this.db.from('follow_ups').select(columns).eq('id', id).maybeSingle(),
    )
    if (error || !data) return null
    return toFollowUpRow(data as Record<string, unknown>)
  }

  async getConversationFlags(
    conversationId: string,
  ): Promise<Pick<ConversationCandidate, 'ai_autoreply_disabled' | 'ai_autoreply_override' | 'assigned_agent_id'> | null> {
    const { data, error } = await this.db
      .from('conversations')
      .select('ai_autoreply_disabled, ai_autoreply_override, assigned_agent_id')
      .eq('id', conversationId)
      .maybeSingle()
    if (error || !data) return null
    const row = data as Record<string, unknown>
    return {
      ai_autoreply_disabled: row.ai_autoreply_disabled === true,
      ai_autoreply_override: row.ai_autoreply_override === true,
      assigned_agent_id: (row.assigned_agent_id as string | null) ?? null,
    }
  }

  async updateFollowUp(
    id: string,
    patch: Partial<Pick<FollowUpRow, 'status' | 'sent_at'>>,
  ): Promise<void> {
    await this.db
      .from('follow_ups')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('id', id)
  }
}

/** Default adapter instance for the cron + manual-send routes. */
export function createFollowUpsDb(): FollowUpsDb {
  return new SupabaseFollowUpsDb()
}
