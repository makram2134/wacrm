// ============================================================
// POST /api/ai/sections/manage
//
// "Managed by AI" — one inbox section, or every section at once.
//
//   Body: { section: "unread" | "today" | "last24h" | "completed"
//                  | "processing" | "no-reply" | "all",
//           limit?: number }        // per-call cap, default 10, max 20
//
// Lists that section's chats and dispatches each through the
// EXISTING AI auto-reply path (dispatchInboundToAiReply via
// src/lib/ai/sections-manage) — no second dispatcher, no direct
// send. Per-chat safety lives in the service: the per-chat AI
// toggle is never overridden, the 24h window and template rules
// are respected, a customer reply stops the chat, and a chat that
// is already answered never gets a duplicate reply. A reply is
// only reported as `replied` when the reply counter advanced or
// last_reply_at moved after the dispatch.
//
// Response: { section, total, processed, replied, skipped,
//             truncated, results: [{ conversationId, contactName,
//             outcome: "replied" | "skipped", reason?, detail? }] }
// ============================================================

import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  createSupabaseSectionManageDeps,
  isSectionManageTarget,
  manageInboxSection,
  SECTION_MANAGE_DEFAULT_LIMIT,
} from '@/lib/ai/sections-manage';

/** Sequential LLM dispatches — same budget as the broadcast resume route. */
export const maxDuration = 300;

const MAX_LIMIT = 20;

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const body = (await request.json().catch(() => ({}))) as {
      section?: unknown;
      limit?: unknown;
    };
    if (!isSectionManageTarget(body.section)) {
      return NextResponse.json(
        {
          error:
            'Invalid section — expected one of "unread", "today", "last24h", "completed", "processing", "no-reply", or "all".',
        },
        { status: 400 }
      );
    }
    const limit =
      typeof body.limit === 'number' && Number.isFinite(body.limit)
        ? Math.max(1, Math.min(MAX_LIMIT, Math.floor(body.limit)))
        : SECTION_MANAGE_DEFAULT_LIMIT;
    const summary = await manageInboxSection(
      {
        accountId,
        // Sender-of-record for the dispatch's audit columns: the
        // owner who clicked "Managed by AI" (mirrors the webhook's
        // configOwnerUserId role, but for a manual trigger).
        configOwnerUserId: userId,
        section: body.section,
        limit,
      },
      createSupabaseSectionManageDeps(supabase, accountId)
    );
    return NextResponse.json(summary);
  } catch (error) {
    return toErrorResponse(error);
  }
}
