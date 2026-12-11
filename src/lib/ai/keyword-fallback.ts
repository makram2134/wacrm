/**
 * Keyword-based fallback answer (dispatch safety net, 2026-12-10).
 *
 * Last-resort layer: AFTER the AI dispatch is awaited in the
 * webhook, if the dispatcher was invoked but no reply exists, the
 * customer still gets an answer instead of silence. Prices ONLY
 * from the verified list below — never invented, never fetched from
 * anywhere else.
 *
 * The dispatcher inserts its bot message synchronously before
 * `dispatchInboundToAiReply` returns (it awaits `engineSendText`,
 * which awaits the `messages` INSERT — see
 * `src/lib/flows/meta-send.ts`), so a post-await "no reply exists"
 * check is reliable with no wait. The send itself re-checks
 * immediately before sending, so a concurrent automation / owner
 * reply landing in between can never double-send.
 *
 * It must NOT fire when the AI deliberately didn't reply — i.e.
 * the dispatcher was never invoked (a flow legitimately consumed
 * the message) — or when anyone already answered. The webhook
 * enforces the "dispatcher was invoked" half with a flag; this
 * module enforces "no bot/owner reply after the inbound" and
 * "this inbound is still the latest customer message" (a newer
 * inbound means the AI will handle that one — skip).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { engineSendText } from "@/lib/flows/meta-send";
import { isSupportConversation } from "./support";

/**
 * Generic fallback — the same wording the AI dispatcher itself
 * sends when it has nothing better (pinned-on handoff fallback).
 * Never silence, never raw JSON.
 */
export const KEYWORD_FALLBACK_GENERIC_REPLY =
  "Ji, batayein aapko exactly kya chahiye? Apni requirement tafseel se batayein.";

export interface KeywordFallbackMatch {
  service: string;
  reply: string;
}

interface KeywordRule {
  service: string;
  reply: string;
  /**
   * All of these substrings must appear (case-insensitive) for the
   * rule to match. Rules are tried in order — platform + metric
   * first, bare metric last (bare defaults to TikTok, the store's
   * first-priority service).
   */
  all: string[];
  /**
   * If any of these substrings appear, the rule does NOT match.
   * Used to keep "low quality" likes on their own cheaper rule.
   */
  none?: string[];
}

/**
 * Verified prices ONLY (2026-12-10 — TikTok 1000 Likes Rs 950 was
 * corrected 2026-12-09; the Rs 150 in the old store file was a
 * mistake; that Rs 150 survives ONLY as the separate 'TikTok Likes
 * Low Quality' service below). Prices updated 2026-12-11 to the
 * owner-approved table (per 1,000 unless noted): TikTok Likes 950,
 * Followers 2499, Views 60, Comments 1699, Shares 250, Saves 350;
 * Instagram Followers 1499, Views 70, Likes 499; YouTube
 * Subscribers 3918, Likes 1058, 4000 Watch Time 15618; Facebook
 * Page Followers 6518; CapCut PC Lifetime 13400, Android Monthly
 * 3000, Android Yearly 9000; Canva 1 Month 598, 1 Year 3000.
 * YouTube Views, Facebook Likes and Facebook Views have NO
 * verified price: their rules below reply WITHOUT any number and
 * must stay BEFORE the bare-metric defaults, or "facebook likes"
 * would fall through to the TikTok Likes price. Never add a price
 * here without the user verifying it.
 */
const KEYWORD_RULES: KeywordRule[] = [
  // Specific CapCut/Canva variants BEFORE the bare capcut/canva
  // defaults below — "capcut android monthly" must not get the PC
  // Lifetime price, and "canva 1 month" must not get the 1 Year one.
  // ("month" also matches "monthly"; "year" also matches "yearly".)
  {
    service: "CapCut Android Monthly",
    reply:
      "Ji! CapCut Pro Android Monthly ke Rs 3000 hain. Order karne ke liye confirm karein, payment details bhej dete hain.",
    all: ["capcut", "month"],
  },
  {
    service: "CapCut Android Yearly",
    reply:
      "Ji! CapCut Pro Android Yearly ke Rs 9000 hain. Order karne ke liye confirm karein, payment details bhej dete hain.",
    all: ["capcut", "year"],
  },
  {
    service: "CapCut PC Lifetime",
    reply:
      "Ji! CapCut PC Lifetime ke Rs 13400 hain. Order karne ke liye confirm karein, payment details bhej dete hain.",
    all: ["capcut"],
  },
  {
    service: "Canva 1 Month",
    reply:
      "Ji! Canva Pro 1 Month ke Rs 598 hain. Order karne ke liye confirm karein, payment details bhej dete hain.",
    all: ["canva", "month"],
  },
  {
    service: "Canva 1 Year",
    reply:
      "Ji! Canva Pro 1 Year ke Rs 3000 hain. Order karne ke liye confirm karein, payment details bhej dete hain.",
    all: ["canva"],
  },
  {
    service: "YouTube 4000 Watch Time",
    reply:
      "Ji! YouTube 4000 Watch Time ke Rs 15618 hain. Order karne ke liye apna channel link bhej dein.",
    all: ["watch", "4000"],
  },
  {
    service: "YouTube 4000 Watch Time",
    reply:
      "Ji! YouTube 4000 Watch Time ke Rs 15618 hain. Order karne ke liye apna channel link bhej dein.",
    all: ["watchtime"],
  },
  {
    service: "YouTube Likes",
    reply:
      "Ji! YouTube Likes (1000) ke Rs 1058 hain. Order karne ke liye video ka link bhej dein.",
    all: ["youtube", "like"],
  },
  // NO verified price for YouTube Views — reply without any number.
  // Must stay before the bare "view" default (TikTok Views) below.
  {
    service: "YouTube Views (no verified price)",
    reply:
      "Ji! YouTube Views ki price confirm karne ke liye hamari website https://ah-vision-store.vercel.app/ check karein ya support se rabta karein.",
    all: ["youtube", "view"],
  },
  {
    service: "Instagram Followers",
    reply:
      "Ji! Instagram Followers (1000) ke Rs 1499 hain. Order karne ke liye apna Instagram username bhej dein.",
    all: ["instagram", "follower"],
  },
  {
    service: "Instagram Likes",
    reply:
      "Ji! Instagram Likes (1000) ke Rs 499 hain. Order karne ke liye post ka link bhej dein.",
    all: ["instagram", "like"],
  },
  {
    service: "Instagram Views",
    reply:
      "Ji! Instagram Views (1000) ke Rs 70 hain. Order karne ke liye post ka link bhej dein.",
    all: ["instagram", "view"],
  },
  {
    service: "Facebook Page Followers",
    reply:
      "Ji! Facebook Page Followers (1000) ke Rs 6518 hain. Order karne ke liye apne page ka link bhej dein.",
    all: ["facebook", "follower"],
  },
  // NO verified price for Facebook Likes/Views — reply without any
  // number. Must stay before the bare "like"/"view" defaults
  // (TikTok prices) below; never quote a TikTok price for these.
  {
    service: "Facebook Likes (no verified price)",
    reply:
      "Ji! Facebook Likes ki price confirm karne ke liye hamari website https://ah-vision-store.vercel.app/ check karein ya support se rabta karein.",
    all: ["facebook", "like"],
  },
  {
    service: "Facebook Views (no verified price)",
    reply:
      "Ji! Facebook Views ki price confirm karne ke liye hamari website https://ah-vision-store.vercel.app/ check karein ya support se rabta karein.",
    all: ["facebook", "view"],
  },
  {
    service: "TikTok Likes Low Quality",
    reply:
      "Ji! TikTok Likes Low Quality (1000) ke Rs 150 hain. Order karne ke liye video ka link bhej dein.",
    all: ["tiktok", "like", "low quality"],
  },
  {
    service: "TikTok Followers",
    reply:
      "Ji! TikTok Followers (1000) ke Rs 2499 hain. Order karne ke liye apna TikTok username bhej dein.",
    all: ["tiktok", "follower"],
  },
  {
    service: "TikTok 1000 Likes",
    reply:
      "Ji! TikTok 1000 Likes ke Rs 950 hain. Order karne ke liye video ka link bhej dein.",
    all: ["tiktok", "like"],
    none: ["low quality"],
  },
  {
    service: "TikTok Views",
    reply:
      "Ji! TikTok Views (1000) ke Rs 60 hain. Order karne ke liye video ka link bhej dein.",
    all: ["tiktok", "view"],
  },
  {
    service: "TikTok Comments",
    reply:
      "Ji! TikTok Comments (1000) ke Rs 1699 hain. Order karne ke liye video ka link bhej dein.",
    all: ["tiktok", "comment"],
  },
  {
    service: "TikTok Shares",
    reply:
      "Ji! TikTok Shares (1000) ke Rs 250 hain. Order karne ke liye video ka link bhej dein.",
    all: ["tiktok", "share"],
  },
  {
    service: "TikTok Saves",
    reply:
      "Ji! TikTok Saves (1000) ke Rs 350 hain. Order karne ke liye video ka link bhej dein.",
    all: ["tiktok", "save"],
  },
  {
    service: "YouTube Subscribers",
    reply:
      "Ji! YouTube Subscribers (1000) ke Rs 3918 hain. Order karne ke liye apna channel link bhej dein.",
    all: ["subscriber"],
  },
  {
    service: "TikTok Followers",
    reply:
      "Ji! TikTok Followers (1000) ke Rs 2499 hain. Order karne ke liye apna TikTok username bhej dein.",
    all: ["follower"],
  },
  {
    service: "TikTok 1000 Likes",
    reply:
      "Ji! TikTok 1000 Likes ke Rs 950 hain. Order karne ke liye video ka link bhej dein.",
    all: ["like"],
    none: ["low quality"],
  },
  {
    service: "TikTok Views",
    reply:
      "Ji! TikTok Views (1000) ke Rs 60 hain. Order karne ke liye video ka link bhej dein.",
    all: ["view"],
  },
];

/**
 * Pure keyword match on the customer's message. First matching
 * rule wins. Returns null when no service matches — the caller
 * then sends the generic reply, never silence.
 */
export function keywordFallbackReply(text: string): KeywordFallbackMatch | null {
  const haystack = (text ?? "").toLowerCase();
  if (!haystack.trim()) return null;
  for (const rule of KEYWORD_RULES) {
    if (rule.none?.some((n) => haystack.includes(n))) continue;
    if (rule.all.every((needle) => haystack.includes(needle))) {
      return { service: rule.service, reply: rule.reply };
    }
  }
  return null;
}

// ============================================================
// Reply-evidence queries — shared by the fallback sender and the
// webhook's idempotent-retry path. All fail OPEN (false / null on
// error, logged): a failed check must never cost the customer
// their only reply, and the immediate pre-send re-check is the
// double-send guard.
// ============================================================

export interface ReplyEvidenceInput {
  conversationId: string;
  /** ISO timestamp of the inbound message. */
  after: string;
}

/**
 * Any bot or owner ('agent') message in this conversation created
 * after the inbound? That is the "someone already answered" signal.
 */
export async function hasBotOrOwnerReplyAfter(
  db: SupabaseClient,
  input: ReplyEvidenceInput,
): Promise<boolean> {
  try {
    const { data, error } = await db
      .from("messages")
      .select("id")
      .eq("conversation_id", input.conversationId)
      .in("sender_type", ["bot", "agent"])
      .gt("created_at", input.after)
      .limit(1);
    if (error) {
      console.error(
        "[keyword-fallback] hasBotOrOwnerReplyAfter failed (treating as no reply):",
        error.message,
      );
      return false;
    }
    return Array.isArray(data) && data.length > 0;
  } catch (err) {
    console.error(
      "[keyword-fallback] hasBotOrOwnerReplyAfter threw (treating as no reply):",
      err instanceof Error ? err.message : err,
    );
    return false;
  }
}

/** Meta message id of the latest customer message, or null. */
export async function latestCustomerMessageId(
  db: SupabaseClient,
  input: { conversationId: string },
): Promise<string | null> {
  try {
    const { data, error } = await db
      .from("messages")
      .select("message_id")
      .eq("conversation_id", input.conversationId)
      .eq("sender_type", "customer")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error || !data) return null;
    const row = data as { message_id?: string } | null;
    return row?.message_id ?? null;
  } catch (err) {
    console.error(
      "[keyword-fallback] latestCustomerMessageId failed:",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

/**
 * Any `auto_reply` usage row for this conversation after the
 * inbound? Evidence the model already ran for this message — the
 * webhook's retry path logs it (a usage row with no reply means the
 * model ran but the send failed, so it does NOT block a retry).
 */
export async function hasAutoReplyUsageAfter(
  db: SupabaseClient,
  input: ReplyEvidenceInput,
): Promise<boolean> {
  try {
    const { data, error } = await db
      .from("ai_usage_log")
      .select("id")
      .eq("conversation_id", input.conversationId)
      .eq("mode", "auto_reply")
      .gt("created_at", input.after)
      .limit(1);
    if (error) {
      console.error(
        "[keyword-fallback] hasAutoReplyUsageAfter failed (treating as none):",
        error.message,
      );
      return false;
    }
    return Array.isArray(data) && data.length > 0;
  } catch (err) {
    console.error(
      "[keyword-fallback] hasAutoReplyUsageAfter threw (treating as none):",
      err instanceof Error ? err.message : err,
    );
    return false;
  }
}

export type KeywordFallbackResult =
  | "sent"
  | "sent_generic"
  | "skipped_has_reply"
  | "skipped_not_latest"
  | "skipped_ai_off"
  | "skipped";

/**
 * Is the AI allowed to reply in this chat right now? Mirrors the
 * dispatcher's own gates (`dispatchInboundToAiReply`): the account
 * master switch + auto-reply must be on, the chat must not be
 * handed off (`ai_autoreply_disabled`), and a human owner must not
 * own the thread (`assigned_agent_id`) — unless the gate is lifted
 * (pinned-on chat or a Support-mode contact), exactly as the
 * dispatcher lifts it.
 *
 * Read FRESH (not the webhook's snapshot) so an owner who took
 * over mid-dispatch is honoured. Only `auto_reply_enabled` /
 * `is_active` are read from `ai_configs` — deliberately NOT the
 * decrypted API key: the fallback is a static-text send that needs
 * no model key, so a broken/missing key must not silence the
 * customer either.
 *
 * Fail OPEN on a read error / missing row: the dispatcher already
 * passed these gates moments ago when it was invoked, so a failed
 * re-read must not cost the customer their only reply. A
 * DEFINITIVE gate reading (disabled / assigned / account off) is
 * what skips the send.
 */
export async function isAiAllowedToReply(
  db: SupabaseClient,
  input: {
    accountId: string;
    conversationId: string;
    contactId: string;
  },
): Promise<boolean> {
  try {
    const { data: conv, error: convErr } = await db
      .from("conversations")
      .select(
        "assigned_agent_id, ai_autoreply_disabled, ai_autoreply_override",
      )
      .eq("id", input.conversationId)
      .maybeSingle();
    if (convErr || !conv) {
      console.error(
        "[keyword-fallback] eligibility conversation read failed (proceeding):",
        convErr?.message ?? "no row",
      );
      return true;
    }
    const row = conv as {
      assigned_agent_id?: string | null;
      ai_autoreply_disabled?: boolean;
      ai_autoreply_override?: boolean;
    };
    if (row.ai_autoreply_disabled) return false;
    const gateLifted =
      row.ai_autoreply_override === true ||
      (await isSupportConversation(db, input.accountId, input.contactId));
    if (row.assigned_agent_id && !gateLifted) return false;
    const { data: cfg, error: cfgErr } = await db
      .from("ai_configs")
      .select("auto_reply_enabled, is_active")
      .eq("account_id", input.accountId)
      .maybeSingle();
    if (cfgErr || !cfg) {
      console.error(
        "[keyword-fallback] eligibility config read failed (proceeding):",
        cfgErr?.message ?? "no row",
      );
      return true;
    }
    const cfgRow = cfg as {
      auto_reply_enabled?: boolean;
      is_active?: boolean;
    };
    if (!cfgRow.is_active || !cfgRow.auto_reply_enabled) return false;
    return true;
  } catch (err) {
    console.error(
      "[keyword-fallback] eligibility check threw (proceeding):",
      err instanceof Error ? err.message : err,
    );
    return true;
  }
}

export interface SendKeywordFallbackInput {
  accountId: string;
  conversationId: string;
  contactId: string;
  userId: string;
  /** Meta message id (wamid) of the inbound being answered. */
  inboundMessageId: string;
  inboundText: string;
  /** ISO timestamp of the inbound message. */
  inboundCreatedAt: string;
}

/**
 * Send the keyword (or generic) fallback reply — ONLY when no
 * bot/owner reply exists after the inbound AND this inbound is
 * still the latest customer message AND the AI is still allowed
 * to reply in this chat (fresh eligibility check — a chat the
 * owner took over mid-dispatch, or one the dispatcher declined
 * via its own gates, never gets a bot fallback). The reply check
 * runs twice: once up front, once immediately before sending, so
 * a reply that lands in between can never double-send. Never
 * throws — any failure resolves to 'skipped' and the webhook
 * continues.
 */
export async function sendKeywordFallbackIfNoReply(
  db: SupabaseClient,
  input: SendKeywordFallbackInput,
): Promise<KeywordFallbackResult> {
  try {
    if (
      await hasBotOrOwnerReplyAfter(db, {
        conversationId: input.conversationId,
        after: input.inboundCreatedAt,
      })
    ) {
      return "skipped_has_reply";
    }
    const latest = await latestCustomerMessageId(db, {
      conversationId: input.conversationId,
    });
    if (latest !== null && latest !== input.inboundMessageId) {
      return "skipped_not_latest";
    }
    // Eligibility — the dispatcher may have declined via its own
    // gates (AI off, assigned human, account off) instead of
    // failing; a bot fallback must not override that decision.
    if (
      !(await isAiAllowedToReply(db, {
        accountId: input.accountId,
        conversationId: input.conversationId,
        contactId: input.contactId,
      }))
    ) {
      return "skipped_ai_off";
    }
    // Re-check immediately before sending — the double-send guard.
    if (
      await hasBotOrOwnerReplyAfter(db, {
        conversationId: input.conversationId,
        after: input.inboundCreatedAt,
      })
    ) {
      return "skipped_has_reply";
    }
    const matched = keywordFallbackReply(input.inboundText);
    const text = matched?.reply ?? KEYWORD_FALLBACK_GENERIC_REPLY;
    await engineSendText({
      accountId: input.accountId,
      userId: input.userId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      text,
    });
    console.info("[keyword-fallback] sent", {
      conversation_id: input.conversationId,
      service: matched?.service ?? null,
    });
    return matched ? "sent" : "sent_generic";
  } catch (err) {
    console.error(
      "[keyword-fallback] sendKeywordFallbackIfNoReply failed (continuing):",
      err instanceof Error ? err.message : err,
    );
    return "skipped";
  }
}
