// ============================================================
// /api/team/auto-tag
//
// GET  — the auto-tag vocabulary (for the Team hub UI).
// POST — enrich one contact with auto-tags from one message.
//
//   Body: { contact_id, message_text }
//
// Background enrichment ONLY. This endpoint is a manual /
// scheduled trigger that runs AFTER any reply is sent. It never
// intercepts a message, never stands the AI down, and never
// consumes a payment confirmation — a confirmation is simply
// tagged `payment_confirmation` and the AI / payment-proof flow
// still answers it. Nothing in the webhook calls this route.
//
// Tagging itself: the AI pass (account's configured provider via
// generateReply) runs first when an AI config exists; any AI
// failure, empty reply, or unparseable output falls back to the
// deterministic rule classifier, so enrichment never fails the
// request. Tags are written through the existing `tags` +
// `contact_tags` tables (see src/lib/team/auto-tagging.ts).
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { loadAiConfig } from '@/lib/ai/config';
import { generateReply } from '@/lib/ai/generate';
import {
  AUTO_TAG_DEFINITIONS,
  AutoTaggingError,
  applyAutoTags,
  classifyMessageTags,
  classifyTagsWithAi,
} from '@/lib/team/auto-tagging';
import { isUuid } from '@/lib/api/v1/pagination';

export async function GET() {
  try {
    await requireRole('agent');
    return NextResponse.json({ tags: AUTO_TAG_DEFINITIONS });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');

    const body = (await request.json().catch(() => null)) as {
      contact_id?: unknown;
      message_text?: unknown;
    } | null;

    if (
      typeof body?.contact_id !== 'string' ||
      !isUuid(body.contact_id)
    ) {
      return NextResponse.json(
        { error: 'contact_id must be a UUID.' },
        { status: 400 },
      );
    }
    if (
      typeof body?.message_text !== 'string' ||
      body.message_text.trim().length === 0
    ) {
      return NextResponse.json(
        { error: 'message_text must be a non-empty string.' },
        { status: 400 },
      );
    }

    const messageText = body.message_text;

    // AI pass first when configured; rules are the always-on
    // fallback (classifyTagsWithAi falls back internally, and a
    // config load failure leaves the rule tags in place).
    let tags = classifyMessageTags(messageText);
    try {
      const config = await loadAiConfig(ctx.supabase, ctx.accountId);
      if (config) {
        tags = await classifyTagsWithAi(async (systemPrompt, userText) => {
          const result = await generateReply({
            config,
            systemPrompt,
            messages: [{ role: 'user', content: userText }],
          });
          return result.text;
        }, messageText);
      }
    } catch {
      // Best-effort AI: the rule tags above stand.
    }

    const result = await applyAutoTags(ctx.supabase, {
      accountId: ctx.accountId,
      contactId: body.contact_id,
      messageText,
      tags,
    });

    return NextResponse.json({
      contact_id: body.contact_id,
      applied: result.applied,
      already_present: result.alreadyPresent,
      failed: result.failed,
    });
  } catch (error) {
    if (error instanceof AutoTaggingError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status },
      );
    }
    return toErrorResponse(error);
  }
}
