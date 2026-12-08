// ============================================================
// Smart deal distribution service (Feature 8).
//
// Flow:
//   1. createDeal() — the user builds a deal (title, description,
//      service, price, images, video, buttons, voice). The price
//      is validated against the verified store price list
//      (src/lib/store-prices.ts) — a deal may only quote a real
//      store price, never an invented one.
//   2. analyzeDeal() — deterministic relevance (relevance.ts)
//      scores every contact, then the AI pass (ai-relevance.ts)
//      refines the shortlist. Results land in
//      deal_distribution_recipients as pending_review.
//   3. approveDealDistribution() — the user reviews the list and
//      approves some/all included customers (or, when the
//      account's auto-send setting is ON and the deal opts in,
//      analyzeDeal() sends immediately — default is review
//      required, never silent auto-send).
//      Sending reuses createBroadcast()/deliverBroadcast() with an
//      APPROVED template, so the same WhatsApp policy guards as
//      Feature 7 apply (approved template only, blocked/opted-out
//      excluded, per-run cap).
//
// Tables (frag-d.sql): marketing_deals, marketing_deal_distributions,
// marketing_deal_distribution_recipients, marketing_deal_settings. Every DB write
// here is defensive: a missing table (fragment not applied yet)
// throws a clear DealError instead of a raw Postgrest dump.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { getStorePrices, lookupStorePrice, type StorePriceEntry } from '@/lib/store-prices';
import {
  createBroadcast,
} from '@/lib/whatsapp/broadcast-core';
import { BULK_MAX_RECIPIENTS_PER_RUN, isTemplateSendable } from '@/lib/bulk-messaging/guards';
import { templateParamsForOffer } from '@/lib/bulk-messaging/campaign';
import { rankDealCandidates, type DealCandidate, type DealInput } from './relevance';
import { refineDealRelevanceWithAi } from './ai-relevance';

export class DealError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'DealError';
    this.code = code;
    this.status = status;
  }
}

export interface DealCreateInput {
  title: string;
  description: string;
  serviceName: string;
  serviceCategory: string;
  /** Price in Rs. Must be one of the store prices for the service. */
  priceRs: number | null;
  templateName: string;
  templateLanguage?: string | null;
  imageUrls?: string[];
  videoUrls?: string[];
  voiceUrl?: string | null;
  buttons?: { label: string; url: string }[];
  /** Opt this deal into automatic sending (needs the account
   *  auto-send setting ON too; default false). */
  autoSend?: boolean;
}

export const DEAL_MAX_TITLE_LENGTH = 120;
export const DEAL_MAX_DESCRIPTION_LENGTH = 2000;
export const DEAL_MAX_IMAGES = 5;
export const DEAL_MAX_VIDEOS = 3;

/** Pure: validate a deal price against the verified store list. */
export function validateDealPrice(
  entries: StorePriceEntry[],
  serviceName: string,
  priceRs: number | null,
): { ok: true; entry: StorePriceEntry } | { ok: false; error: string } {
  const entry = lookupStorePrice(entries, serviceName);
  if (!entry) {
    return {
      ok: false,
      error: `Service "${serviceName}" is not in the verified store price list — a deal can only quote a real store service.`,
    };
  }
  if (priceRs === null) return { ok: true, entry };
  if (!entry.prices.includes(priceRs)) {
    return {
      ok: false,
      error: `Rs ${priceRs} is not a verified price for "${entry.name}" (verified: Rs ${entry.prices.join(', Rs ')}). Prices are never invented.`,
    };
  }
  return { ok: true, entry };
}

/** Pure: validate the deal builder fields (before any DB/pricing call). */
export function validateDealInput(input: DealCreateInput): string[] {
  const errors: string[] = [];
  if (!input.title?.trim()) errors.push('Deal title is required.');
  else if (input.title.trim().length > DEAL_MAX_TITLE_LENGTH) errors.push('Deal title is too long.');
  if (!input.description?.trim()) errors.push('Deal description is required.');
  else if (input.description.trim().length > DEAL_MAX_DESCRIPTION_LENGTH) errors.push('Deal description is too long.');
  if (!input.serviceName?.trim()) errors.push('Service is required.');
  if (!input.templateName?.trim()) errors.push('An approved WhatsApp template is required — free-form deal text is not sent.');
  if ((input.imageUrls ?? []).length > DEAL_MAX_IMAGES) errors.push(`At most ${DEAL_MAX_IMAGES} images per deal.`);
  if ((input.videoUrls ?? []).length > DEAL_MAX_VIDEOS) errors.push(`At most ${DEAL_MAX_VIDEOS} videos per deal.`);
  for (const url of [...(input.imageUrls ?? []), ...(input.videoUrls ?? [])]) {
    if (typeof url !== 'string' || !/^https?:\/\/\S+$/i.test(url)) errors.push(`Invalid media URL: ${url}`);
  }
  if (input.voiceUrl && !/^https?:\/\/\S+$/i.test(input.voiceUrl)) errors.push('Invalid voice message URL.');
  return errors;
}

export async function createDeal(
  db: SupabaseClient,
  accountId: string,
  input: DealCreateInput,
): Promise<{ id: string; serviceName: string; serviceCategory: string }> {
  const errors = validateDealInput(input);
  if (errors.length > 0) throw new DealError('validation_failed', errors[0], 400);
  const entries = await getStorePrices();
  const checked = validateDealPrice(entries, input.serviceName, input.priceRs);
  if (!checked.ok) throw new DealError('invalid_price', checked.error, 400);

  const { data: template, error: templateError } = await db
    .from('message_templates')
    .select('name, status')
    .eq('account_id', accountId)
    .eq('name', input.templateName.trim())
    .maybeSingle();
  if (templateError) throw new DealError('internal', 'Failed to load templates.', 500);
  if (!template) throw new DealError('template_not_found', `Template "${input.templateName}" does not exist.`, 400);
  if (!isTemplateSendable((template as { status: string | null }).status)) {
    throw new DealError(
      'template_not_approved',
      `Template "${input.templateName}" is not APPROVED — only approved templates can be sent.`,
      400,
    );
  }

  const { data, error } = await db
    .from('marketing_deals')
    .insert({
      account_id: accountId,
      title: input.title.trim(),
      description: input.description.trim(),
      service_name: checked.entry.name,
      service_category: checked.entry.category,
      price_rs: input.priceRs,
      template_name: input.templateName.trim(),
      template_language: input.templateLanguage ?? 'en_US',
      image_urls: input.imageUrls ?? [],
      video_urls: input.videoUrls ?? [],
      voice_url: input.voiceUrl ?? null,
      buttons: input.buttons ?? [],
      auto_send: Boolean(input.autoSend),
      status: 'draft',
    })
    .select('id')
    .single();
  if (error || !data) {
    throw new DealError('internal', `Failed to create deal: ${error?.message ?? 'unknown error'}`, 500);
  }
  return {
    id: (data as { id: string }).id,
    serviceName: checked.entry.name,
    serviceCategory: checked.entry.category,
  };
}

/** Account-level auto-send setting. Default: review required. */
export async function getDealAutoSend(
  db: SupabaseClient,
  accountId: string,
): Promise<boolean> {
  try {
    const { data } = await db
      .from('marketing_deal_settings')
      .select('auto_send_enabled')
      .eq('account_id', accountId)
      .maybeSingle();
    return Boolean((data as { auto_send_enabled?: boolean } | null)?.auto_send_enabled);
  } catch {
    return false;
  }
}

export async function setDealAutoSend(
  db: SupabaseClient,
  accountId: string,
  enabled: boolean,
): Promise<void> {
  const { error } = await db
    .from('marketing_deal_settings')
    .upsert({ account_id: accountId, auto_send_enabled: enabled }, { onConflict: 'account_id' });
  if (error) throw new DealError('internal', `Failed to save deal settings: ${error.message}`, 500);
}

interface DealRow {
  id: string;
  title: string;
  description: string;
  service_name: string;
  service_category: string;
  price_rs: number | null;
  template_name: string;
  template_language: string | null;
  image_urls: string[] | null;
  video_urls: string[] | null;
  voice_url: string | null;
  buttons: { label: string; url: string }[] | null;
  auto_send: boolean;
  status: string;
}

async function loadDeal(db: SupabaseClient, accountId: string, dealId: string): Promise<DealRow> {
  const { data, error } = await db
    .from('marketing_deals')
    .select('*')
    .eq('account_id', accountId)
    .eq('id', dealId)
    .maybeSingle();
  if (error || !data) throw new DealError('not_found', 'Deal not found.', 404);
  return data as DealRow;
}

/** Load candidate signals for every contact in the account. Defensive:
 *  a missing optional table (tags / orders / messages) degrades to
 *  "no signal from that source" instead of failing the analysis. */
export async function loadDealCandidates(
  db: SupabaseClient,
  accountId: string,
): Promise<DealCandidate[]> {
  const { data: contacts, error } = await db
    .from('contacts')
    .select('id, name, phone, is_blocked')
    .eq('account_id', accountId)
    .limit(2000);
  if (error || !contacts) throw new DealError('internal', 'Failed to load contacts.', 500);
  const ids = (contacts as { id: string }[]).map((c) => c.id);
  if (ids.length === 0) return [];

  const optedOut = new Set<string>();
  try {
    const { data } = await db.from('bulk_message_opt_outs').select('contact_id').eq('account_id', accountId);
    for (const r of (data ?? []) as { contact_id: string }[]) optedOut.add(r.contact_id);
  } catch { /* no opt-outs recorded */ }

  const ordersByContact = new Map<string, DealCandidate['orders']>();
  try {
    const { data } = await db
      .from('orders')
      .select('contact_id, service_name, service_category, status')
      .eq('account_id', accountId)
      .in('contact_id', ids);
    for (const o of (data ?? []) as { contact_id: string; service_name: string | null; service_category: string | null; status: string | null }[]) {
      const list = ordersByContact.get(o.contact_id) ?? [];
      list.push({ serviceName: o.service_name, serviceCategory: o.service_category, status: o.status });
      ordersByContact.set(o.contact_id, list);
    }
  } catch { /* orders unavailable — relevance falls back to chat/tags */ }

  const tagsByContact = new Map<string, string[]>();
  try {
    const { data: tagRows } = await db
      .from('contact_tags')
      .select('contact_id, tag_id')
      .in('contact_id', ids);
    const tagIds = [...new Set(((tagRows ?? []) as { tag_id: string }[]).map((r) => r.tag_id))];
    const namesById = new Map<string, string>();
    if (tagIds.length > 0) {
      const { data: tags } = await db.from('tags').select('id, name').in('id', tagIds);
      for (const t of (tags ?? []) as { id: string; name: string }[]) namesById.set(t.id, t.name);
    }
    for (const row of (tagRows ?? []) as { contact_id: string; tag_id: string }[]) {
      const name = namesById.get(row.tag_id);
      if (!name) continue;
      const list = tagsByContact.get(row.contact_id) ?? [];
      list.push(name);
      tagsByContact.set(row.contact_id, list);
    }
  } catch { /* tags optional (Worker C taxonomy may not exist yet) */ }

  // Recent customer messages per conversation (last 20 per contact is
  // plenty for relevance; full history is never pulled or sent to AI).
  const messagesByContact = new Map<string, DealCandidate['messages']>();
  const lastInbound = new Map<string, string>();
  const excerpts = new Map<string, string>();
  try {
    const { data: conversations } = await db
      .from('conversations')
      .select('id, contact_id, last_message_at')
      .eq('account_id', accountId)
      .in('contact_id', ids);
    const convToContact = new Map<string, string>();
    for (const conv of (conversations ?? []) as { id: string; contact_id: string; last_message_at: string | null }[]) {
      convToContact.set(conv.id, conv.contact_id);
      if (conv.last_message_at) {
        const prev = lastInbound.get(conv.contact_id);
        if (!prev || conv.last_message_at > prev) lastInbound.set(conv.contact_id, conv.last_message_at);
      }
    }
    const convIds = [...convToContact.keys()];
    if (convIds.length > 0) {
      const { data: messages } = await db
        .from('messages')
        .select('conversation_id, content_text, sender_type, created_at')
        .in('conversation_id', convIds)
        .eq('sender_type', 'customer')
        .eq('content_type', 'text')
        .order('created_at', { ascending: false })
        .limit(5000);
      for (const m of (messages ?? []) as { conversation_id: string; content_text: string | null; sender_type: string | null; created_at: string }[]) {
        const contactId = convToContact.get(m.conversation_id);
        if (!contactId) continue;
        const list = messagesByContact.get(contactId) ?? [];
        if (list.length < 20) {
          list.push({ text: m.content_text, senderType: m.sender_type });
          if (!excerpts.has(contactId) && (m.content_text ?? '').trim()) {
            excerpts.set(contactId, (m.content_text as string).trim());
          }
        }
        messagesByContact.set(contactId, list);
      }
    }
  } catch { /* chat signals unavailable — orders/tags still score */ }

  return (contacts as { id: string; name: string | null; phone: string | null; is_blocked?: boolean | null }[]).map(
    (c) => ({
      contactId: c.id,
      name: c.name,
      phone: c.phone,
      isBlocked: c.is_blocked,
      optedOut: optedOut.has(c.id),
      tags: tagsByContact.get(c.id) ?? [],
      orders: ordersByContact.get(c.id) ?? [],
      messages: messagesByContact.get(c.id) ?? [],
      lastInboundAt: lastInbound.get(c.id) ?? null,
    }),
  );
}

export interface AnalyzeDealResult {
  distributionId: string;
  included: number;
  excluded: number;
  aiApplied: boolean;
  aiError: string | null;
  /** True when auto-send fired immediately (both toggles on). */
  autoSent: boolean;
  broadcastId: string | null;
  /** Broadcast plan for the route to fan out in after() (auto-send only). */
  plan: Awaited<ReturnType<typeof createBroadcast>> | null;
}

/**
 * "Send to AI": analyze the CRM + chats for a deal and record the
 * ranked list for review. Sends immediately ONLY when the account
 * auto-send setting AND the deal's auto_send are both on.
 */
export async function analyzeDeal(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  dealId: string,
): Promise<AnalyzeDealResult> {
  const deal = await loadDeal(db, accountId, dealId);
  const dealInput: DealInput = {
    title: deal.title,
    description: deal.description,
    serviceName: deal.service_name,
    serviceCategory: deal.service_category,
  };
  const candidates = await loadDealCandidates(db, accountId);
  const deterministic = rankDealCandidates(candidates, dealInput);

  // Excerpts for the AI pass: latest customer words per included contact.
  const excerpts = new Map<string, string>();
  for (const c of candidates) {
    const first = (c.messages ?? []).find((m) => (m.text ?? '').trim());
    if (first?.text) excerpts.set(c.contactId, first.text.trim());
  }
  const { refined, aiApplied, aiError } = await refineDealRelevanceWithAi(
    db,
    accountId,
    dealInput,
    deterministic,
    excerpts,
  );

  const { data: dist, error: distError } = await db
    .from('marketing_deal_distributions')
    .insert({
      account_id: accountId,
      deal_id: deal.id,
      status: 'pending_review',
      ai_applied: aiApplied,
      ai_error: aiError,
      included_count: refined.filter((r) => r.included).length,
      excluded_count: refined.filter((r) => !r.included).length,
    })
    .select('id')
    .single();
  if (distError || !dist) {
    throw new DealError('internal', `Failed to record distribution: ${distError?.message ?? 'unknown error'}`, 500);
  }
  const distributionId = (dist as { id: string }).id;
  const rows = refined.map((r) => ({
    distribution_id: distributionId,
    contact_id: r.contactId,
    relevance_score: r.score,
    reasons: r.reasons,
    status: r.included ? 'approved_pending' : 'excluded',
    exclusion_reason: r.exclusionReason,
  }));
  // Chunked insert — a large account can exceed a single insert batch.
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await db.from('marketing_deal_distribution_recipients').insert(rows.slice(i, i + 500));
    if (error) throw new DealError('internal', `Failed to record recipients: ${error.message}`, 500);
  }

  const autoSendOn = deal.auto_send && (await getDealAutoSend(db, accountId));
  if (autoSendOn) {
    const sent = await sendApprovedDistribution(db, accountId, userId, deal, distributionId, null);
    return {
      distributionId,
      included: refined.filter((r) => r.included).length,
      excluded: refined.filter((r) => !r.included).length,
      aiApplied,
      aiError,
      autoSent: true,
      broadcastId: sent.broadcastId,
      plan: sent.plan,
    };
  }
  return {
    distributionId,
    included: refined.filter((r) => r.included).length,
    excluded: refined.filter((r) => !r.included).length,
    aiApplied,
    aiError,
    autoSent: false,
    broadcastId: null,
    plan: null,
  };
}

/**
 * Send an approved distribution via the broadcast pipeline.
 * `approvedContactIds` null = send to every recipient the AI
 * included; otherwise only those ids (review flow).
 */
export async function sendApprovedDistribution(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  deal: DealRow,
  distributionId: string,
  approvedContactIds: string[] | null,
): Promise<{ broadcastId: string; sent: number; skipped: number; plan: Awaited<ReturnType<typeof createBroadcast>> }> {
  const { data: recipients, error } = await db
    .from('marketing_deal_distribution_recipients')
    .select('contact_id, status, contact:contacts(id, phone, is_blocked)')
    .eq('distribution_id', distributionId);
  if (error || !recipients) {
    throw new DealError('internal', 'Failed to load distribution recipients.', 500);
  }
  const wanted = approvedContactIds === null ? null : new Set(approvedContactIds);
  const sendable = (
    (recipients ?? []) as unknown as {
      contact_id: string;
      status: string;
      contact: { id: string; phone: string | null; is_blocked?: boolean | null } | null;
    }[]
  ).filter(
    (r) =>
      r.status === 'approved_pending' &&
      r.contact?.phone?.startsWith('+') &&
      !r.contact?.is_blocked &&
      (wanted === null || wanted.has(r.contact_id)),
  );
  if (sendable.length === 0) {
    throw new DealError('no_sendable_recipients', 'No approved customer can receive this deal.', 400);
  }
  if (sendable.length > BULK_MAX_RECIPIENTS_PER_RUN) {
    throw new DealError(
      'recipients_over_cap',
      `This distribution has ${sendable.length} recipients — over the ${BULK_MAX_RECIPIENTS_PER_RUN} per-run cap. Approve a smaller set.`,
      400,
    );
  }
  const params = templateParamsForOffer(null, {
    title: deal.title,
    description: deal.description,
    templateName: deal.template_name,
    contactIds: [],
  });
  const plan = await createBroadcast(db, accountId, userId, {
    name: `Deal: ${deal.title}`,
    templateName: deal.template_name,
    templateLanguage: deal.template_language ?? 'en_US',
    recipients: sendable.map((r) => ({ to: (r.contact?.phone as string).trim(), params })),
  });
  // Mark the sent recipients + distribution; the caller fans out
  // `plan` in after() via deliverBroadcast().
  await db
    .from('marketing_deal_distribution_recipients')
    .update({ status: 'sent', broadcast_id: plan.broadcastId })
    .eq('distribution_id', distributionId)
    .in('contact_id', sendable.map((r) => r.contact_id));
  await db
    .from('marketing_deal_distributions')
    .update({ status: 'sending', broadcast_id: plan.broadcastId, sent_count: sendable.length })
    .eq('id', distributionId);
  await db.from('marketing_deals').update({ status: 'sent' }).eq('id', deal.id);
  return { broadcastId: plan.broadcastId, sent: sendable.length, skipped: (recipients as unknown[]).length - sendable.length, plan };
}
