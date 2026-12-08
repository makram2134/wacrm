import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { isMissingTableError } from '@/lib/sales/db'

/**
 * GET /api/ai/agents — the account's agents with their manager,
 * their ONE instruction (their "mind"), and their assigned key.
 * POST /api/ai/agents — add an agent under a manager.
 * PATCH /api/ai/agents — edit name / instruction / manager / key /
 *   is_active (api_key_id: null unassigns the key — the agent then
 *   runs on pool rotation / the primary key).
 * DELETE /api/ai/agents?id= — remove one.
 *
 * An agent's instruction is its whole mind: exactly one job plus
 * hard boundaries. The route refuses an empty instruction.
 */

const AGENT_COLUMNS =
  'id, manager_id, name, instruction, api_key_id, is_active, last_used_at, last_error, cooldown_until, created_at'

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
      .from('ai_agents')
      .select(AGENT_COLUMNS)
      .eq('account_id', accountId)
      .order('created_at', { ascending: true })
    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ agents: [], hierarchy_available: false })
      }
      throw error
    }
    return NextResponse.json({ agents: data ?? [], hierarchy_available: true })
  } catch (error) {
    return toErrorResponse(error)
  }
}

async function assertManagerInAccount(
  supabase: Awaited<ReturnType<typeof requireRole>>['supabase'],
  accountId: string,
  managerId: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from('ai_managers')
    .select('id')
    .eq('id', managerId)
    .eq('account_id', accountId)
    .maybeSingle()
  return !error && !!data
}

async function assertKeyInAccount(
  supabase: Awaited<ReturnType<typeof requireRole>>['supabase'],
  accountId: string,
  keyId: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from('ai_api_keys')
    .select('id')
    .eq('id', keyId)
    .eq('account_id', accountId)
    .maybeSingle()
  return !error && !!data
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const limit = checkRateLimit(`ai-agents:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') return bad('body must be a JSON object')
    const managerId = typeof body.manager_id === 'string' ? body.manager_id : ''
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    const instruction =
      typeof body.instruction === 'string' ? body.instruction.trim() : ''
    const apiKeyId =
      typeof body.api_key_id === 'string' && body.api_key_id
        ? body.api_key_id
        : null
    if (!managerId) return bad('manager_id is required')
    if (!name) return bad('name is required')
    if (!instruction) {
      return bad('instruction is required — an agent without one instruction has no mind')
    }
    if (!(await assertManagerInAccount(supabase, accountId, managerId))) {
      return bad('manager not found', 404)
    }
    if (apiKeyId && !(await assertKeyInAccount(supabase, accountId, apiKeyId))) {
      return bad('api key not found', 404)
    }
    const { data, error } = await supabase
      .from('ai_agents')
      .insert({
        account_id: accountId,
        manager_id: managerId,
        name,
        instruction,
        api_key_id: apiKeyId,
      })
      .select(AGENT_COLUMNS)
      .single()
    if (error) {
      if (isMissingTableError(error)) return missingTable()
      throw error
    }
    return NextResponse.json({ agent: data }, { status: 201 })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function PATCH(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const limit = checkRateLimit(`ai-agents:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    if (!body || typeof body.id !== 'string') return bad('id is required')
    const patch: Record<string, unknown> = {}
    if (typeof body.manager_id === 'string' && body.manager_id) {
      if (!(await assertManagerInAccount(supabase, accountId, body.manager_id))) {
        return bad('manager not found', 404)
      }
      patch.manager_id = body.manager_id
    }
    if (typeof body.name === 'string' && body.name.trim()) {
      patch.name = body.name.trim()
    }
    if (typeof body.instruction === 'string' && body.instruction.trim()) {
      patch.instruction = body.instruction.trim()
    }
    // Explicit null unassigns the key; a string reassigns it.
    if ('api_key_id' in body) {
      if (body.api_key_id === null) {
        patch.api_key_id = null
      } else if (typeof body.api_key_id === 'string' && body.api_key_id) {
        if (!(await assertKeyInAccount(supabase, accountId, body.api_key_id))) {
          return bad('api key not found', 404)
        }
        patch.api_key_id = body.api_key_id
      } else {
        return bad('api_key_id must be a key id or null')
      }
    }
    if (typeof body.is_active === 'boolean') patch.is_active = body.is_active
    if (Object.keys(patch).length === 0) return bad('nothing to update')
    patch.updated_at = new Date().toISOString()
    const { data, error } = await supabase
      .from('ai_agents')
      .update(patch)
      .eq('id', body.id)
      .eq('account_id', accountId)
      .select(AGENT_COLUMNS)
      .maybeSingle()
    if (error) throw error
    if (!data) return bad('agent not found', 404)
    return NextResponse.json({ agent: data })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function DELETE(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const limit = checkRateLimit(`ai-agents:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const id = new URL(request.url).searchParams.get('id')
    if (!id) return bad('id is required')
    const { error } = await supabase
      .from('ai_agents')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId)
    if (error) throw error
    return NextResponse.json({ deleted: true })
  } catch (error) {
    return toErrorResponse(error)
  }
}
