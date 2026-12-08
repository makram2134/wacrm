import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { encrypt } from '@/lib/whatsapp/encryption'
import { isMissingTableError } from '@/lib/sales/db'
import { MAX_POOL_KEYS } from '@/lib/ai/key-pool'
import { normalizeOpenAiCompatibleBaseUrl } from '@/lib/ai/providers/openai-compatible'
import type { AiProvider } from '@/lib/ai/types'

/**
 * GET /api/ai/keys — list the account's pool keys (health + labels).
 * POST /api/ai/keys — add a key (max 6). DELETE /api/ai/keys?id= —
 * remove one. PATCH /api/ai/keys — toggle is_active.
 *
 * Key VALUES are never returned, never logged, and stored encrypted
 * (AES-256-GCM, same pattern as ai_configs). A missing table (the
 * batch fragment not applied yet) reads as an empty pool, never a
 * 500 — the hierarchy simply runs head-direct until it lands.
 */

const KEY_COLUMNS =
  'id, label, provider, model, base_url, is_active, last_used_at, last_error, cooldown_until, created_at'

const PROVIDERS: AiProvider[] = ['openai', 'anthropic', 'openai_compatible']

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status })
}

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent')
    const { data, error } = await supabase
      .from('ai_api_keys')
      .select(KEY_COLUMNS)
      .eq('account_id', accountId)
      .order('created_at', { ascending: true })
    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ keys: [], pool_available: false })
      }
      throw error
    }
    return NextResponse.json({ keys: data ?? [], pool_available: true })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const limit = checkRateLimit(`ai-keys:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') return bad('body must be a JSON object')

    const label = typeof body.label === 'string' ? body.label.trim() : ''
    const provider = body.provider as AiProvider
    const model = typeof body.model === 'string' ? body.model.trim() : ''
    const baseUrl = typeof body.base_url === 'string' ? body.base_url.trim() : ''
    const apiKey = typeof body.api_key === 'string' ? body.api_key.trim() : ''

    if (!label) return bad('label is required')
    if (!PROVIDERS.includes(provider)) return bad('provider must be openai, anthropic, or openai_compatible')
    if (apiKey.length < 10) return bad('api_key looks too short to be a real key')
    if (provider === 'openai_compatible') {
      try {
        normalizeOpenAiCompatibleBaseUrl(baseUrl)
      } catch {
        return bad('base_url must be a valid https URL for OpenAI-compatible keys')
      }
    }

    const { data: existing, error: countErr } = await supabase
      .from('ai_api_keys')
      .select('id')
      .eq('account_id', accountId)
    if (countErr) {
      if (isMissingTableError(countErr)) {
        return NextResponse.json(
          { error: 'The key pool tables are not installed yet — ask your admin to apply the batch migration.' },
          { status: 503 },
        )
      }
      throw countErr
    }
    if ((existing ?? []).length >= MAX_POOL_KEYS) {
      return bad(`at most ${MAX_POOL_KEYS} keys can be added — remove one first`)
    }

    const { data, error } = await supabase
      .from('ai_api_keys')
      .insert({
        account_id: accountId,
        label,
        provider,
        model: model || null,
        base_url: provider === 'openai_compatible' ? baseUrl : null,
        api_key: encrypt(apiKey),
      })
      .select(KEY_COLUMNS)
      .single()
    if (error) throw error
    return NextResponse.json({ key: data }, { status: 201 })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function PATCH(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const limit = checkRateLimit(`ai-keys:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    if (!body || typeof body.id !== 'string' || typeof body.is_active !== 'boolean') {
      return bad('id and is_active are required')
    }
    const { data, error } = await supabase
      .from('ai_api_keys')
      .update({ is_active: body.is_active })
      .eq('id', body.id)
      .eq('account_id', accountId)
      .select(KEY_COLUMNS)
      .maybeSingle()
    if (error) throw error
    if (!data) return bad('key not found', 404)
    return NextResponse.json({ key: data })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function DELETE(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const limit = checkRateLimit(`ai-keys:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const id = new URL(request.url).searchParams.get('id')
    if (!id) return bad('id is required')
    const { error } = await supabase
      .from('ai_api_keys')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId)
    if (error) throw error
    // Agents on this key keep working: ai_agents.api_key_id is
    // ON DELETE SET NULL, so they fall back to pool rotation.
    return NextResponse.json({ deleted: true })
  } catch (error) {
    return toErrorResponse(error)
  }
}
