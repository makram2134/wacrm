// ============================================================
// AI auto-tagging (Phase 5, Team & Agent Productivity).
//
// Tags chats automatically from message content, reusing the
// existing `tags` + `contact_tags` tables (migration 001, account
// scoped by migration 017) and the existing tag-write pattern
// (src/lib/contacts/tag-write.ts: unique (contact_id, tag_id)
// makes re-tagging a no-op).
//
// HARD RULE — background enrichment only. Tagging NEVER
// intercepts, delays, or consumes a message, NEVER stands the AI
// down, and NEVER blocks payment-confirmation handling. A
// payment-confirmation message is TAGGED (`payment_confirmation`)
// and left alone — the AI / payment-proof flow still answers it.
// This module has no webhook hook: it runs only from the manual /
// scheduled enrichment endpoint (POST /api/team/auto-tag), AFTER
// any reply is sent, or on demand from the Team hub. Do not call
// it from src/app/api/whatsapp/webhook/route.ts.
//
// Two classifiers, same vocabulary:
//   1. `classifyMessageTags` — deterministic keyword rules
//      (English + Roman Urdu, the store's working languages).
//      Zero cost, zero latency, always available.
//   2. `classifyTagsWithAi` — optional AI pass over the same
//      vocabulary via an injected text generator (the route wires
//      `generateReply` from src/lib/ai/generate.ts). Any AI
//      failure, empty reply, or unparseable output falls back to
//      (1) — tagging must never fail the request that asked for it.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import { getT, type TranslateValues } from '@/lib/i18n/translate';
import { translateWithFallback } from '@/lib/orders/tracking';
import { isUuid } from '@/lib/api/v1/pagination';

const NAMESPACE = 'Team.autoTagging';
const t = getT(NAMESPACE);

function tx(key: string, fallback: string, values?: TranslateValues): string {
  return translateWithFallback(t, NAMESPACE, key, fallback, values);
}

export class AutoTaggingError extends Error {
  readonly status: number;

  constructor(message: string, status = 500) {
    super(message);
    this.name = 'AutoTaggingError';
    this.status = status;
  }
}

// ============================================================
// Vocabulary
// ============================================================

/** Fixed tag vocabulary. New tags = one new entry here + rules. */
export const AUTO_TAGS = [
  'order',
  'complaint',
  'price_question',
  'support',
  'payment_confirmation',
  'delivery',
  'refund',
  'greeting',
] as const;

export type AutoTag = (typeof AUTO_TAGS)[number];

export function isAutoTag(value: unknown): value is AutoTag {
  return (
    typeof value === 'string' &&
    (AUTO_TAGS as readonly string[]).includes(value)
  );
}

export interface AutoTagDefinition {
  tag: AutoTag;
  /** Tag row name stored in `tags.name`. */
  name: string;
  /** Default chip colour for the Team hub. */
  color: string;
  description: string;
}

export const AUTO_TAG_DEFINITIONS: AutoTagDefinition[] = [
  {
    tag: 'order',
    name: 'order',
    color: '#22c55e',
    description: 'Customer is placing, confirming, or asking about an order.',
  },
  {
    tag: 'complaint',
    name: 'complaint',
    color: '#ef4444',
    description: 'Customer is unhappy, reporting a problem, or complaining.',
  },
  {
    tag: 'price_question',
    name: 'price_question',
    color: '#f59e0b',
    description: 'Customer is asking what something costs.',
  },
  {
    tag: 'support',
    name: 'support',
    color: '#3b82f6',
    description: 'General help question — how something works, account help.',
  },
  {
    tag: 'payment_confirmation',
    name: 'payment_confirmation',
    color: '#8b5cf6',
    description:
      'Customer says they paid / sent money / sent a screenshot. Tag only — never consume the message.',
  },
  {
    tag: 'delivery',
    name: 'delivery',
    color: '#06b6d4',
    description: 'Delivery time, address, tracking, or courier question.',
  },
  {
    tag: 'refund',
    name: 'refund',
    color: '#f97316',
    description: 'Customer is asking about or requesting a refund.',
  },
  {
    tag: 'greeting',
    name: 'greeting',
    color: '#84cc16',
    description: 'Greeting / small talk with no request attached.',
  },
];

// ============================================================
// Rule-based classifier (pure, deterministic)
// ============================================================

/**
 * Mirrors PAYMENT_CONFIRMATION_RE in src/lib/marketing/inbound-menu.ts:
 * "payment kar di hai" / "screenshot bhej di" — the customer is
 * CONFIRMING a payment, not asking about payment methods. Kept as a
 * local copy (that regex is not exported) so the two stay in sync by
 * inspection; if the inbound-menu pattern changes, update this one.
 */
const PAYMENT_CONFIRMATION_RE =
  /\b(payment|paid|paisa|paisay|screenshot|amount)\b[\s\S]{0,40}\b(kar di(ya|a)?|bhej di(ya|a)?|de di(ya|a)?|done|ho ?ga(y|ya|i)|sent|paid)\b/i;

const TAG_RULES: Array<{ tag: AutoTag; re: RegExp }> = [
  {
    tag: 'payment_confirmation',
    re: PAYMENT_CONFIRMATION_RE,
  },
  {
    tag: 'refund',
    re: /\b(refund|wapis|wapas|paisa wapis|money back|return (kar|karo|karna|kr)|refund (chahiye|kar|karo|do|dein))\b/i,
  },
  {
    tag: 'complaint',
    re: /\b(complaint|shikayat|shikayet|ghalat|wrong|kharaab|kharab|damage|damaged|fraud|dhoka|scam|not (working|received)|nahi (mila|aya|aaya|hua)|late|der|pareshan|gussa|angry|disappointed)\b/i,
  },
  {
    tag: 'price_question',
    re: /\b(price|qimat|qeemat|rate|kitne (ka|ki|ke|mein)|how much|cost|charges|discount|offer|sasta|mehnga|mehenga)\b/i,
  },
  {
    tag: 'delivery',
    re: /\b(deliver(y|ed)?|delivery time|kab (tak|aayega|ayega|milega)|tracking|track (kar|karo)|courier|address|pata|location|dispatch|parcel)\b/i,
  },
  {
    tag: 'order',
    re: /\b(order|buy|kharid|kharidna|book (kar|karo|karna)|place order|confirm (kar|karo|karna)|mujhe chahiye|chahiye|chahye|i want|i need|place (an? )?order)\b/i,
  },
  {
    tag: 'support',
    re: /\b(help|madad|kaise|how (to|do|can|does)|kya (hai|hoga|karun|karoon)|problem|masla|issue|samajh|explain|account|password|login)\b/i,
  },
  {
    tag: 'greeting',
    re: /^(salam|assalam|aoa|hello|hi+|hey|good (morning|afternoon|evening)|subha bakhair|adaab)\b/i,
  },
];

/**
 * Classify one inbound message into zero or more auto-tags.
 * Pure — safe to call anywhere, including tests and the
 * enrichment endpoint. Returns tags in vocabulary order,
 * de-duplicated. Empty / whitespace-only text yields [].
 */
export function classifyMessageTags(messageText: string): AutoTag[] {
  const text = messageText.trim();
  if (!text) return [];
  const found: AutoTag[] = [];
  for (const { tag, re } of TAG_RULES) {
    if (re.test(text)) found.push(tag);
  }
  return found;
}

/** True iff the message is a payment confirmation (tag, never consume). */
export function isPaymentConfirmation(messageText: string): boolean {
  return PAYMENT_CONFIRMATION_RE.test(messageText.trim());
}

// ============================================================
// AI classifier (optional pass, same vocabulary, rules fallback)
// ============================================================

export const AUTO_TAG_SYSTEM_PROMPT = [
  'You tag one customer chat message for a small shop CRM.',
  `Reply with a JSON array of zero or more of these exact tags: ${AUTO_TAGS.join(', ')}.`,
  'Example: ["price_question", "order"]. Reply with ONLY the JSON array, no other text.',
].join(' ');

/**
 * Parse a model's reply into validated auto-tags. Accepts a bare
 * JSON array, or an object with a `tags` array. Anything else —
 * prose, unknown tags, malformed JSON — yields [] so the caller
 * can fall back to the rule classifier.
 */
export function parseAiTagResponse(rawText: string): AutoTag[] {
  const text = rawText.trim();
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Some models wrap the array in prose or fences — fish out the
    // first [...] block and try once more, then give up.
    const match = text.match(/\[[\s\S]*?\]/);
    if (!match) return [];
    try {
      parsed = JSON.parse(match[0]);
    } catch {
      return [];
    }
  }
  const candidates = Array.isArray(parsed)
    ? parsed
    : (parsed as { tags?: unknown } | null)?.tags;
  if (!Array.isArray(candidates)) return [];
  const found: AutoTag[] = [];
  for (const value of candidates) {
    if (isAutoTag(value) && !found.includes(value)) found.push(value);
  }
  // Keep vocabulary order for stable output.
  return AUTO_TAGS.filter((tag) => found.includes(tag));
}

/**
 * AI tag pass. `generateText` is injected so this stays pure and
 * testable — the route wires it to `generateReply` with the
 * account's AI config. On ANY failure (provider error, empty
 * reply, no parseable tags) returns the rule-based classification
 * instead of throwing: enrichment must never fail the request.
 */
export async function classifyTagsWithAi(
  generateText: (systemPrompt: string, userText: string) => Promise<string>,
  messageText: string,
): Promise<AutoTag[]> {
  const fallback = classifyMessageTags(messageText);
  try {
    const raw = await generateText(AUTO_TAG_SYSTEM_PROMPT, messageText);
    const aiTags = parseAiTagResponse(raw);
    return aiTags.length > 0 ? aiTags : fallback;
  } catch {
    return fallback;
  }
}

// ============================================================
// Applying tags (DB) — reuses tags + contact_tags
// ============================================================

export interface ApplyAutoTagsInput {
  accountId: string;
  contactId: string;
  messageText: string;
  /** Optional pre-classified tags; defaults to classifyMessageTags. */
  tags?: AutoTag[];
}

export interface ApplyAutoTagsResult {
  applied: AutoTag[];
  alreadyPresent: AutoTag[];
  failed: AutoTag[];
}

async function findOrCreateTagId(
  db: SupabaseClient,
  accountId: string,
  tag: AutoTag,
): Promise<string> {
  const { data, error } = await db
    .from('tags')
    .select('id')
    .eq('account_id', accountId)
    .eq('name', tag)
    .maybeSingle();

  if (error) {
    throw new AutoTaggingError(
      tx('tags.lookupFailed', 'Could not look up tags.'),
    );
  }
  if (data) return (data as { id: string }).id;

  const color =
    AUTO_TAG_DEFINITIONS.find((d) => d.tag === tag)?.color ?? '#3b82f6';
  const { data: created, error: insertError } = await db
    .from('tags')
    .insert({ account_id: accountId, name: tag, color })
    .select('id')
    .maybeSingle();

  if (insertError || !created) {
    throw new AutoTaggingError(
      tx('tags.createFailed', 'Could not create tag.'),
    );
  }
  return (created as { id: string }).id;
}

/**
 * Apply auto-tags to a contact — the enrichment step. Verifies the
 * contact belongs to the account, then for each tag finds-or-creates
 * the `tags` row and inserts into `contact_tags` (unique
 * (contact_id, tag_id) → duplicates are a no-op, reported in
 * `alreadyPresent`). Per-tag DB failures are collected in `failed`
 * and never throw: one bad tag must not lose the rest.
 *
 * Background enrichment only — see the module header. Never call
 * from the webhook's AI-dispatch path.
 */
export async function applyAutoTags(
  db: SupabaseClient,
  input: ApplyAutoTagsInput,
): Promise<ApplyAutoTagsResult> {
  if (!isUuid(input.contactId)) {
    throw new AutoTaggingError(
      tx('tags.invalidContactId', 'Invalid contact id.'),
      400,
    );
  }

  const { data: contact, error: contactError } = await db
    .from('contacts')
    .select('id')
    .eq('id', input.contactId)
    .eq('account_id', input.accountId)
    .maybeSingle();

  if (contactError) {
    throw new AutoTaggingError(
      tx('tags.verifyFailed', 'Could not verify the contact.'),
    );
  }
  if (!contact) {
    throw new AutoTaggingError(
      tx('tags.contactNotFound', 'Contact not found.'),
      404,
    );
  }

  const tags = input.tags ?? classifyMessageTags(input.messageText);
  const result: ApplyAutoTagsResult = {
    applied: [],
    alreadyPresent: [],
    failed: [],
  };

  for (const tag of tags) {
    try {
      const tagId = await findOrCreateTagId(db, input.accountId, tag);
      const { error } = await db
        .from('contact_tags')
        .insert({ contact_id: input.contactId, tag_id: tagId })
        .select('id')
        .maybeSingle();

      if (error?.code === '23505') {
        result.alreadyPresent.push(tag);
      } else if (error) {
        result.failed.push(tag);
      } else {
        result.applied.push(tag);
      }
    } catch {
      result.failed.push(tag);
    }
  }

  return result;
}
