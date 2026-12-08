/**
 * Sales Pipeline mirroring for orders (feature 2).
 *
 * Every order is mirrored as a deal on the account's default Sales
 * Pipeline — the first-created pipeline, the same one the pipelines
 * UI selects by default — so the existing pipeline view stays
 * truthful:
 *
 *   order_placed  -> stage "Order Placed"
 *   payment_done  -> stage "Payment Done"
 *   delivered     -> stage "Completed" (+ deal status 'won')
 *   cancelled     -> deal status 'lost' (stage unchanged)
 *
 * The seeded pipeline only ships New Lead -> Won, so the three
 * order stages are created on the default pipeline when they don't
 * exist yet (additive: existing stages are never touched).
 *
 * The deal is linked back to its order through
 * `deals.notes = "wacrm-order:<order id>"` — the orders table has
 * no deal_id column, and notes is the stable lookup key.
 *
 * The orchestration here is store-agnostic (a small interface the
 * caller adapts to Supabase); the mirror is best-effort from the
 * API routes — a mirror failure is logged, never blocks the order.
 */
import type { Order } from './types'
import { orderStatusToStageName } from './transitions'

export interface PipelineRow {
  id: string
}

export interface StageRow {
  id: string
  name: string
  position: number
}

export interface DealRow {
  id: string
}

export interface DealMirrorStore {
  /** First-created pipeline for the account, or null. */
  getDefaultPipeline(accountId: string): Promise<PipelineRow | null>
  getStages(pipelineId: string): Promise<StageRow[]>
  createStage(
    pipelineId: string,
    stage: { name: string; color: string; position: number },
  ): Promise<StageRow>
  getDealByNote(accountId: string, note: string): Promise<DealRow | null>
  insertDeal(deal: {
    user_id: string
    account_id: string
    pipeline_id: string
    stage_id: string
    contact_id: string
    conversation_id: string | null
    title: string
    value: number
    currency: string
    notes: string
    status: string
  }): Promise<DealRow>
  updateDeal(
    dealId: string,
    patch: { stage_id?: string; status?: string },
  ): Promise<void>
}

export const ORDER_STAGE_COLORS: Record<string, string> = {
  'Order Placed': '#f97316',
  'Payment Done': '#eab308',
  Completed: '#22c55e',
}

/** Stable link between a deal and its order. */
export function orderDealNote(orderId: string): string {
  return `wacrm-order:${orderId}`
}

function dealTitle(order: Order): string {
  return `Order: ${order.service_name}`
}

async function ensureStage(
  store: DealMirrorStore,
  pipelineId: string,
  stageName: string,
): Promise<StageRow | null> {
  const stages = await store.getStages(pipelineId)
  const existing = stages.find(
    (s) => s.name.trim().toLowerCase() === stageName.toLowerCase(),
  )
  if (existing) return existing
  const position =
    stages.reduce((max, s) => Math.max(max, s.position), -1) + 1
  return store.createStage(pipelineId, {
    name: stageName,
    color: ORDER_STAGE_COLORS[stageName] ?? '#3b82f6',
    position,
  })
}

/**
 * Create the deal for a newly placed order, or move the existing
 * one to the right stage when it already exists. Returns null when
 * the account has no pipeline at all (orders-only fallback).
 */
export async function mirrorOrderToDeal(
  store: DealMirrorStore,
  input: { accountId: string; userId: string; order: Order },
): Promise<DealRow | null> {
  const { accountId, userId, order } = input
  const stageName = orderStatusToStageName(order.status)
  const pipeline = await store.getDefaultPipeline(accountId)
  if (!pipeline) return null

  const note = orderDealNote(order.id)
  const existing = await store.getDealByNote(accountId, note)

  if (existing) {
    // Order already mirrored (e.g. a retried create) — just make
    // sure the deal sits on the right stage.
    if (stageName) {
      const stage = await ensureStage(store, pipeline.id, stageName)
      if (stage) await store.updateDeal(existing.id, { stage_id: stage.id })
    }
    return existing
  }

  if (!stageName) return null
  const stage = await ensureStage(store, pipeline.id, stageName)
  if (!stage) return null

  return store.insertDeal({
    user_id: userId,
    account_id: accountId,
    pipeline_id: pipeline.id,
    stage_id: stage.id,
    contact_id: order.contact_id,
    conversation_id: order.conversation_id,
    title: dealTitle(order),
    value: order.total_rs,
    currency: 'PKR',
    notes: note,
    status: 'open',
  })
}

/**
 * Move the mirrored deal after an order status change. Returns
 * false when there is nothing to mirror (no pipeline / no deal) —
 * the caller logs and carries on; the order update already landed.
 */
export async function syncOrderDealOnStatusChange(
  store: DealMirrorStore,
  input: { accountId: string; userId: string; order: Order },
): Promise<boolean> {
  const { accountId, order } = input
  const pipeline = await store.getDefaultPipeline(accountId)
  if (!pipeline) return false

  const note = orderDealNote(order.id)
  const deal = await store.getDealByNote(accountId, note)
  if (!deal) {
    // Deal missing (created before mirroring existed, or deleted by
    // hand) — recreate it in the new status's stage.
    const created = await mirrorOrderToDeal(store, input)
    return created !== null
  }

  const stageName = orderStatusToStageName(order.status)
  const patch: { stage_id?: string; status?: string } = {}
  if (stageName) {
    const stage = await ensureStage(store, pipeline.id, stageName)
    if (stage) patch.stage_id = stage.id
  }
  if (order.status === 'delivered') patch.status = 'won'
  if (order.status === 'cancelled') patch.status = 'lost'
  if (Object.keys(patch).length === 0) return true

  await store.updateDeal(deal.id, patch)
  return true
}

/**
 * Supabase adapter for the store interface. `client` is the
 * RLS-scoped SSR client from `requireRole('agent')` — deals inserts
 * require the agent role (migration 017).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createSupabaseDealMirrorStore(client: any): DealMirrorStore {
  return {
    async getDefaultPipeline(accountId: string) {
      const { data, error } = await client
        .from('pipelines')
        .select('id')
        .eq('account_id', accountId)
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle()
      if (error || !data) return null
      return data as PipelineRow
    },
    async getStages(pipelineId: string) {
      const { data, error } = await client
        .from('pipeline_stages')
        .select('id, name, position')
        .eq('pipeline_id', pipelineId)
        .order('position')
      if (error) return []
      return (data ?? []) as StageRow[]
    },
    async createStage(pipelineId, stage) {
      const { data, error } = await client
        .from('pipeline_stages')
        .insert({ pipeline_id: pipelineId, ...stage })
        .select('id, name, position')
        .single()
      if (error || !data) throw new Error(error?.message ?? 'stage create failed')
      return data as StageRow
    },
    async getDealByNote(accountId: string, note: string) {
      const { data, error } = await client
        .from('deals')
        .select('id')
        .eq('account_id', accountId)
        .eq('notes', note)
        .maybeSingle()
      if (error || !data) return null
      return data as DealRow
    },
    async insertDeal(deal) {
      const { data, error } = await client
        .from('deals')
        .insert(deal)
        .select('id')
        .single()
      if (error || !data) throw new Error(error?.message ?? 'deal insert failed')
      return data as DealRow
    },
    async updateDeal(dealId: string, patch) {
      const { error } = await client
        .from('deals')
        .update(patch)
        .eq('id', dealId)
      if (error) throw new Error(error.message)
    },
  }
}
