import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { isMissingTableError } from '@/lib/sales/db'
import {
  DEFAULT_HEAD_INSTRUCTIONS,
  saveHeadInstructions,
} from '@/lib/ai/hierarchy'

/**
 * GET /api/ai/head — the HEAD's mind (its routing + oversight
 * instructions). `is_default` is true when no custom text is
 * stored yet, so the UI can say so honestly.
 * PATCH /api/ai/head — replace the head's instructions.
 */

const MAX_INSTRUCTIONS_CHARS = 4000

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent')
    let instructions = DEFAULT_HEAD_INSTRUCTIONS
    let isDefault = true
    try {
      const { data, error } = await supabase
        .from('ai_head_instructions')
        .select('instructions')
        .eq('account_id', accountId)
        .maybeSingle()
      if (error) {
        if (!isMissingTableError(error)) throw error
      } else if (data?.instructions?.trim()) {
        instructions = data.instructions
        isDefault = false
      }
    } catch (err) {
      // A missing table reads as "default mind", never a 500.
      if (!isMissingTableError(err)) throw err
    }
    return NextResponse.json({ instructions, is_default: isDefault })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function PATCH(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const limit = checkRateLimit(`ai-head:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    const instructions =
      body && typeof body.instructions === 'string'
        ? body.instructions.trim()
        : ''
    if (!instructions) {
      return NextResponse.json(
        { error: 'instructions are required — the head without instructions has no mind' },
        { status: 400 },
      )
    }
    if (instructions.length > MAX_INSTRUCTIONS_CHARS) {
      return NextResponse.json(
        { error: `instructions are too long (max ${MAX_INSTRUCTIONS_CHARS} characters)` },
        { status: 400 },
      )
    }
    const saved = await saveHeadInstructions(supabase, accountId, instructions)
    if (!saved) {
      return NextResponse.json(
        { error: 'The hierarchy tables are not installed yet — ask your admin to apply the batch migration.' },
        { status: 503 },
      )
    }
    return NextResponse.json({ instructions })
  } catch (error) {
    return toErrorResponse(error)
  }
}
