import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { loadAiConfig } from '@/lib/ai/config'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { AiError } from '@/lib/ai/types'
import {
  getTranscriptForMessage,
  listTranscriptsForConversation,
  transcribeVoiceNoteForMessage,
} from '@/lib/team/transcript'
import { isMissingTableError } from '@/lib/sales/db'

/**
 * GET /api/team/transcripts?conversation_id=… — stored voice-note
 * transcripts for a conversation, as { transcripts: [{ message_id,
 * transcript, source, created_at }] }. A missing table (Phase 5
 * migration not applied) reads as an empty list, never a 500.
 * Transcripts are stored, never re-transcribed on read.
 *
 * POST /api/team/transcripts — transcribe one voice-note message
 * on demand (inbox button). Body: { message_id }. Returns
 * { transcript, reused } — `reused: true` when a stored transcript
 * already existed and Gemini was not called. Read-only observer:
 * never runs in the webhook path and never touches payment
 * handling.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent')
    const conversationId = new URL(request.url).searchParams.get('conversation_id')
    if (!conversationId) {
      return NextResponse.json(
        { error: 'conversation_id is required' },
        { status: 400 },
      )
    }
    const { data: conversation, error: convErr } = await supabase
      .from('conversations')
      .select('id')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr) {
      console.error('[team/transcripts] conversation lookup error:', convErr)
      return NextResponse.json(
        { error: 'failed to load conversation' },
        { status: 500 },
      )
    }
    if (!conversation) {
      return NextResponse.json(
        { error: 'conversation not found' },
        { status: 404 },
      )
    }
    const map = await listTranscriptsForConversation(supabase, accountId, conversationId)
    const transcripts = [...map.values()].map((t) => ({
      message_id: t.message_id,
      transcript: t.transcript,
      source: t.source,
      created_at: t.created_at,
    }))
    return NextResponse.json({ transcripts })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent')
    const body = await request.json().catch(() => null)
    const messageId =
      body && typeof body.message_id === 'string' ? body.message_id.trim() : ''
    if (!messageId) {
      return NextResponse.json(
        { error: 'message_id is required' },
        { status: 400 },
      )
    }

    // RLS scopes the client to the caller's account, so a missing
    // row means "not yours / not found" either way.
    const { data: message, error: msgErr } = await supabase
      .from('messages')
      .select('id, conversation_id, content_type, media_url, media_type')
      .eq('id', messageId)
      .maybeSingle()
    if (msgErr) {
      console.error('[team/transcripts] message lookup error:', msgErr)
      return NextResponse.json(
        { error: 'failed to load message' },
        { status: 500 },
      )
    }
    if (!message) {
      return NextResponse.json({ error: 'message not found' }, { status: 404 })
    }
    const row = message as {
      id: string
      conversation_id: string
      content_type: string
      media_url: string | null
      media_type: string | null
    }
    if (row.content_type !== 'audio') {
      return NextResponse.json(
        { error: 'message is not a voice note' },
        { status: 400 },
      )
    }

    // A stored transcript wins — never re-transcribe.
    const existing = await getTranscriptForMessage(supabase, accountId, row.id)
    if (existing) {
      return NextResponse.json({ transcript: existing.transcript, reused: true })
    }

    const { data: conversation } = await supabase
      .from('conversations')
      .select('contact_id')
      .eq('id', row.conversation_id)
      .maybeSingle()

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      console.error('[team/transcripts] loadAiConfig error:', err)
      throw new AiError('stored AI key could not be read', {
        code: 'key_decrypt_failed',
        status: 400,
      })
    })
    if (!config) {
      return NextResponse.json(
        { error: 'AI is not configured for this account', code: 'ai_not_configured' },
        { status: 400 },
      )
    }

    const result = await transcribeVoiceNoteForMessage({
      db: supabaseAdmin(),
      accountId,
      message: {
        id: row.id,
        conversation_id: row.conversation_id,
        contact_id: (conversation as { contact_id?: string | null } | null)?.contact_id ?? null,
        content_type: row.content_type,
        media_url: row.media_url,
        media_type: row.media_type,
      },
      config,
    })
    return NextResponse.json(result)
  } catch (error) {
    if (error instanceof AiError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status },
      )
    }
    if (isMissingTableError(error)) {
      return NextResponse.json(
        { error: 'voice transcripts are not available yet' },
        { status: 500 },
      )
    }
    if (error instanceof Error && /Gemini-backed|no audio URL/.test(error.message)) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    return toErrorResponse(error)
  }
}
