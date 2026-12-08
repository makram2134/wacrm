import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { isMissingTableError } from '@/lib/sales/db'
import {
  DEFAULT_MANAGERS,
  isManagerDomain,
  type ManagerDomain,
} from '@/lib/ai/hierarchy'

/**
 * GET /api/ai/managers — the account's managers with their
 * instructions (their "minds").
 * POST /api/ai/managers — create one manager, or
 *   { seed_defaults: true } to create the five default managers
 *   (Sales, Support, Follow-ups, Orders, Deals) with their default
 *   instruction sets and default agents. Idempotent: existing
 *   managers are left alone, and default agents are only added to
 *   managers that have none yet.
 * PATCH /api/ai/managers — edit a manager's name / instructions /
 *   is_active. DELETE /api/ai/managers?id= — remove one (its agents
 *   go with it).
 */

const MANAGER_COLUMNS = 'id, domain, name, instructions, is_active, created_at'

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status })
}

function missingTable() {
  return NextResponse.json(
    { error: 'The hierarchy tables are not installed yet — ask your admin to apply the batch migration.' },
    { status: 503 },
  )
}

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent')
    const { data, error } = await supabase
      .from('ai_managers')
      .select(MANAGER_COLUMNS)
      .eq('account_id', accountId)
      .order('created_at', { ascending: true })
    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ managers: [], hierarchy_available: false })
      }
      throw error
    }
    return NextResponse.json({ managers: data ?? [], hierarchy_available: true })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const limit = checkRateLimit(`ai-managers:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') return bad('body must be a JSON object')

    if (body.seed_defaults === true) {
      const managers = DEFAULT_MANAGERS.map((m) => ({
        account_id: accountId,
        domain: m.domain,
        name: m.name,
        instructions: m.instructions,
      }))
      const { error: upsertErr } = await supabase
        .from('ai_managers')
        .upsert(managers, { onConflict: 'account_id,domain', ignoreDuplicates: true })
      if (upsertErr) {
        if (isMissingTableError(upsertErr)) return missingTable()
        throw upsertErr
      }
      // Add each default manager's agents where it has none yet.
      const { data: allManagers, error: listErr } = await supabase
        .from('ai_managers')
        .select('id, domain')
        .eq('account_id', accountId)
      if (listErr) throw listErr
      for (const mgr of allManagers ?? []) {
        const spec = DEFAULT_MANAGERS.find((m) => m.domain === mgr.domain)
        if (!spec) continue
        const { data: existingAgents, error: agentsErr } = await supabase
          .from('ai_agents')
          .select('id')
          .eq('account_id', accountId)
          .eq('manager_id', mgr.id)
          .limit(1)
        if (agentsErr) throw agentsErr
        if ((existingAgents ?? []).length > 0) continue
        const { error: insertErr } = await supabase.from('ai_agents').insert(
          spec.agents.map((a) => ({
            account_id: accountId,
            manager_id: mgr.id,
            name: a.name,
            instruction: a.instruction,
          })),
        )
        if (insertErr) throw insertErr
      }
      const { data, error } = await supabase
        .from('ai_managers')
        .select(MANAGER_COLUMNS)
        .eq('account_id', accountId)
        .order('created_at', { ascending: true })
      if (error) throw error
      return NextResponse.json({ managers: data ?? [] }, { status: 201 })
    }

    const domain = body.domain as ManagerDomain
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    const instructions =
      typeof body.instructions === 'string' ? body.instructions.trim() : ''
    if (!isManagerDomain(domain)) {
      return bad('domain must be sales, support, follow_ups, orders, or deals')
    }
    if (!name) return bad('name is required')
    if (!instructions) return bad('instructions are required — a manager without instructions has no mind')
    const { data, error } = await supabase
      .from('ai_managers')
      .insert({ account_id: accountId, domain, name, instructions })
      .select(MANAGER_COLUMNS)
      .single()
    if (error) {
      if (isMissingTableError(error)) return missingTable()
      // Unique (account_id, domain) — one manager per domain.
      if (String(error.message).includes('ai_managers_account_id_domain_key')) {
        return bad('a manager already exists for this domain')
      }
      throw error
    }
    return NextResponse.json({ manager: data }, { status: 201 })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function PATCH(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const limit = checkRateLimit(`ai-managers:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    if (!body || typeof body.id !== 'string') return bad('id is required')
    const patch: Record<string, unknown> = {}
    if (typeof body.name === 'string' && body.name.trim()) {
      patch.name = body.name.trim()
    }
    if (typeof body.instructions === 'string' && body.instructions.trim()) {
      patch.instructions = body.instructions.trim()
    }
    if (typeof body.is_active === 'boolean') patch.is_active = body.is_active
    if (Object.keys(patch).length === 0) return bad('nothing to update')
    patch.updated_at = new Date().toISOString()
    const { data, error } = await supabase
      .from('ai_managers')
      .update(patch)
      .eq('id', body.id)
      .eq('account_id', accountId)
      .select(MANAGER_COLUMNS)
      .maybeSingle()
    if (error) throw error
    if (!data) return bad('manager not found', 404)
    return NextResponse.json({ manager: data })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function DELETE(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const limit = checkRateLimit(`ai-managers:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const id = new URL(request.url).searchParams.get('id')
    if (!id) return bad('id is required')
    const { error } = await supabase
      .from('ai_managers')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId)
    if (error) throw error
    return NextResponse.json({ deleted: true })
  } catch (error) {
    return toErrorResponse(error)
  }
}
