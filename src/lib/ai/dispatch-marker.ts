/**
 * Dispatch-attempt marker (dispatch safety net, 2026-12-10).
 *
 * The webhook had no record that a dispatch was ever attempted for
 * an inbound message: when a delivery died mid-`after()` — after
 * the message insert but before the AI dispatch — there was nothing
 * in the DB to prove it, and the Vercel logs that could have shown
 * it are gone after 1 hour (Hobby retention). Three customers in
 * 24 h (Bilal Khan, It's Khan, Dill Sa Dill Tak) were left with no
 * reply and no trace.
 *
 * `markDispatchAttempt` writes one row per inbound into the
 * existing append-only `audit_log` table (migration 080) right
 * after the idempotent message insert and BEFORE the flow / AI
 * dispatch, so a missing marker proves the dispatch never ran —
 * and the watchdog reads exactly this convention:
 *   action = 'ai_dispatch_attempt'
 *   entity_type = 'inbound_message'
 *   entity_id = messages.id (UUID)
 *   details = { meta_message_id, conversation_id }
 *
 * Best-effort by design: it NEVER throws and never blocks the
 * dispatch (try/catch inside, errors logged). A structured
 * console.info line with the same fields is emitted either way —
 * the 1-hour Vercel window is how the parent diagnoses live.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

/** Action / entity_type the watchdog reads — do not change. */
export const DISPATCH_ATTEMPT_ACTION = "ai_dispatch_attempt";
export const DISPATCH_ATTEMPT_ENTITY_TYPE = "inbound_message";

export interface MarkDispatchAttemptInput {
  accountId: string;
  conversationId: string;
  /** Internal UUID from the messages row (NOT the Meta wamid). */
  messageId: string;
  /** Meta message id (wamid). */
  metaMessageId: string;
}

/**
 * Record that dispatch started for one inbound message. Never
 * throws — a failed insert is logged and the dispatch continues.
 */
export async function markDispatchAttempt(
  db: SupabaseClient,
  input: MarkDispatchAttemptInput,
): Promise<void> {
  console.info("[dispatch-marker] ai_dispatch_attempt", {
    account_id: input.accountId,
    conversation_id: input.conversationId,
    message_id: input.messageId,
    meta_message_id: input.metaMessageId,
  });
  try {
    const { error } = await db.from("audit_log").insert({
      account_id: input.accountId,
      actor_id: null,
      action: DISPATCH_ATTEMPT_ACTION,
      entity_type: DISPATCH_ATTEMPT_ENTITY_TYPE,
      entity_id: input.messageId,
      details: {
        meta_message_id: input.metaMessageId,
        conversation_id: input.conversationId,
      },
    });
    if (error) {
      console.error(
        "[dispatch-marker] audit_log insert failed:",
        error.message,
      );
    }
  } catch (err) {
    console.error(
      "[dispatch-marker] markDispatchAttempt failed (continuing):",
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Latest dispatch attempt for one inbound message, if any. Used by
 * the idempotent-retry path in the webhook: a marker newer than the
 * route's maxDuration means the first delivery may still be in
 * flight, so a duplicate must NOT re-run the pipeline yet. Never
 * throws — a failed lookup reads as "no attempt", which is the
 * fail-open direction for the retry (re-running is safe: the
 * retry re-checks for a reply immediately before dispatching).
 */
export async function findDispatchAttempt(
  db: SupabaseClient,
  input: { messageId: string },
): Promise<{ attemptedAt: string } | null> {
  try {
    const { data, error } = await db
      .from("audit_log")
      .select("created_at")
      .eq("action", DISPATCH_ATTEMPT_ACTION)
      .eq("entity_id", input.messageId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error || !data) return null;
    const row = data as { created_at?: string } | null;
    if (!row?.created_at) return null;
    return { attemptedAt: row.created_at };
  } catch (err) {
    console.error(
      "[dispatch-marker] findDispatchAttempt failed (treating as no attempt):",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}
