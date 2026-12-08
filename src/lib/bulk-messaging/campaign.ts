// ============================================================
// Bulk messaging campaign service (Feature 7).
//
// A bulk campaign is a thin record on top of the existing
// broadcast pipeline — it does NOT duplicate the send path:
//
//   bulk_campaigns row  ──▶  broadcasts row (+ broadcast_recipients)
//                              created by createBroadcast() and
//                              fanned out by deliverBroadcast().
//
// Per-recipient delivery (sent / delivered / read / failed) is
// therefore read off `broadcast_recipients`, which Meta's status
// webhooks keep advancing — the same source the Broadcasts pages
// already show. The campaign row only carries the offer itself
// (title, description, media, buttons, voice) and the guard
// outcome (how many were skipped and why).
//
// Policy, enforced here before anything is sent:
//   - template must exist AND be APPROVED (free-form bulk text is
//     never sent — business-initiated messages outside the 24h
//     window require an approved template);
//   - blocked + opted-out + invalid-phone contacts are skipped
//     and reported, never sent;
//   - the attached voice note is NOT sent as a business-initiated
//     message (Meta forbids audio outside the 24h window as a
//     template-less send). It is stored on the campaign for the
//     agent to send manually inside an open conversation, and the
//     response says so plainly.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  createBroadcast,
  type BroadcastPlan,
} from '@/lib/whatsapp/broadcast-core';
import { extractTemplateVariables } from '@/lib/whatsapp/template-validators';
import {
  isTemplateSendable,
  resolveBulkRecipients,
  summarizeDelivery,
  validateBulkCampaignInput,
  type BulkCampaignInput,
  type BulkRecipientCandidate,
} from './guards';

export class BulkCampaignError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'BulkCampaignError';
    this.code = code;
    this.status = status;
  }
}

export interface BulkCampaignCreated {
  campaignId: string | null;
  /** False when the bulk_campaigns table is not migrated yet — the
   *  broadcast still went out and delivery is tracked there. */
  campaignRecorded: boolean;
  broadcastId: string;
  sendable: number;
  skipped: { blocked: number; optedOut: number; invalidPhone: number; duplicates: number };
  /** Voice note was stored, NOT sent (see module header). */
  voiceNoteStoredNotSent: boolean;
  plan: BroadcastPlan;
}

interface TemplateRow {
  name: string;
  status: string | null;
  body_text: string | null;
}

/** Fill a template's {{variables}} from the offer, in order. */
export function templateParamsForOffer(
  bodyText: string | null,
  input: BulkCampaignInput,
): string[] {
  const keys = extractTemplateVariables(bodyText ?? '');
  if (keys.length === 0) return [];
  const values = [input.title.trim(), input.description.trim()];
  return keys.map((_, i) => values[i] ?? '');
}

async function loadOptedOutIds(
  db: SupabaseClient,
  accountId: string,
): Promise<Set<string>> {
  try {
    const { data, error } = await db
      .from('bulk_message_opt_outs')
      .select('contact_id')
      .eq('account_id', accountId);
    if (error || !data) return new Set();
    return new Set((data as { contact_id: string }[]).map((r) => r.contact_id));
  } catch {
    // Table not migrated yet — treat as "no opt-outs recorded".
    return new Set();
  }
}

/**
 * Validate, guard and persist a bulk campaign, returning the
 * broadcast plan for the caller to fan out in `after()`. Nothing
 * is sent by this function.
 */
export async function createBulkCampaign(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  input: BulkCampaignInput,
): Promise<BulkCampaignCreated> {
  const errors = validateBulkCampaignInput(input);
  if (errors.length > 0) {
    throw new BulkCampaignError('validation_failed', errors[0].message, 400);
  }

  // Approved-template guard — the hard WhatsApp policy rule.
  const { data: template, error: templateError } = await db
    .from('message_templates')
    .select('name, status, body_text')
    .eq('account_id', accountId)
    .eq('name', input.templateName.trim())
    .maybeSingle();
  if (templateError) {
    throw new BulkCampaignError('internal', 'Failed to load templates.', 500);
  }
  const templateRow = template as TemplateRow | null;
  if (!templateRow) {
    throw new BulkCampaignError(
      'template_not_found',
      `Template "${input.templateName}" does not exist for this account.`,
      400,
    );
  }
  if (!isTemplateSendable(templateRow.status)) {
    throw new BulkCampaignError(
      'template_not_approved',
      `Template "${input.templateName}" is ${templateRow.status ?? 'unknown'} — only APPROVED templates can be sent as bulk messages. Free-form bulk text is not sent.`,
      400,
    );
  }

  // Resolve the selected contacts (account-scoped) + opt-outs.
  const { data: contacts, error: contactsError } = await db
    .from('contacts')
    .select('id, phone, is_blocked')
    .eq('account_id', accountId)
    .in('id', input.contactIds);
  if (contactsError) {
    throw new BulkCampaignError('internal', 'Failed to load selected contacts.', 500);
  }
  const optedOut = await loadOptedOutIds(db, accountId);
  const candidates: BulkRecipientCandidate[] = (
    (contacts ?? []) as { id: string; phone: string | null; is_blocked?: boolean | null }[]
  ).map((c) => ({ id: c.id, phone: c.phone, isBlocked: c.is_blocked, optedOut: optedOut.has(c.id) }));
  const resolved = resolveBulkRecipients(candidates);
  if (resolved.sendable.length === 0) {
    throw new BulkCampaignError(
      'no_sendable_recipients',
      'No selected customer can receive this message (all blocked, opted out, or missing a valid international phone number).',
      400,
    );
  }

  const params = templateParamsForOffer(templateRow.body_text, input);
  const plan = await createBroadcast(db, accountId, userId, {
    name: `Bulk: ${input.title.trim()}`,
    templateName: input.templateName.trim(),
    templateLanguage: input.templateLanguage ?? 'en_US',
    recipients: resolved.sendable.map((c) => ({
      to: (c.phone ?? '').trim(),
      params,
    })),
  });

  // Campaign record (offer + guard outcome). Missing table (not yet
  // migrated) must not lose the send — record the gap honestly.
  let campaignId: string | null = null;
  let campaignRecorded = false;
  try {
    const { data, error } = await db
      .from('bulk_campaigns')
      .insert({
        account_id: accountId,
        broadcast_id: plan.broadcastId,
        title: input.title.trim(),
        description: input.description.trim(),
        template_name: input.templateName.trim(),
        template_language: plan.templateLanguage,
        image_urls: input.imageUrls ?? [],
        voice_url: input.voiceUrl ?? null,
        buttons: input.buttons ?? [],
        total_selected: input.contactIds.length,
        skipped_blocked: resolved.blocked.length,
        skipped_opted_out: resolved.optedOut.length,
        skipped_invalid_phone: resolved.invalidPhone.length,
        skipped_duplicates: resolved.duplicates,
        status: 'sending',
      })
      .select('id')
      .single();
    if (!error && data) {
      campaignId = (data as { id: string }).id;
      campaignRecorded = true;
    }
  } catch {
    campaignRecorded = false;
  }

  return {
    campaignId,
    campaignRecorded,
    broadcastId: plan.broadcastId,
    sendable: resolved.sendable.length,
    skipped: {
      blocked: resolved.blocked.length,
      optedOut: resolved.optedOut.length,
      invalidPhone: resolved.invalidPhone.length,
      duplicates: resolved.duplicates,
    },
    voiceNoteStoredNotSent: Boolean(input.voiceUrl),
    plan,
  };
}

export interface BulkCampaignDeliveryRow {
  contactId: string | null;
  contactName: string | null;
  phone: string | null;
  status: string;
  whatsappMessageId: string | null;
  errorMessage: string | null;
  sentAt: string | null;
}

export interface BulkCampaignDelivery {
  campaign: Record<string, unknown> | null;
  summary: ReturnType<typeof summarizeDelivery>;
  recipients: BulkCampaignDeliveryRow[];
}

/** Per-recipient delivery for a campaign, via its broadcast rows. */
export async function getBulkCampaignDelivery(
  db: SupabaseClient,
  accountId: string,
  campaignId: string,
): Promise<BulkCampaignDelivery | null> {
  const { data: campaign, error } = await db
    .from('bulk_campaigns')
    .select('*')
    .eq('account_id', accountId)
    .eq('id', campaignId)
    .maybeSingle();
  if (error || !campaign) return null;
  const row = campaign as Record<string, unknown>;
  const broadcastId = row.broadcast_id as string | null;
  if (!broadcastId) {
    return { campaign: row, summary: summarizeDelivery([]), recipients: [] };
  }
  const { data: recipients } = await db
    .from('broadcast_recipients')
    .select('contact_id, status, whatsapp_message_id, error_message, sent_at, contact:contacts(name, phone)')
    .eq('broadcast_id', broadcastId);
  const list = ((recipients ?? []) as unknown as {
    contact_id: string | null;
    status: string;
    whatsapp_message_id: string | null;
    error_message: string | null;
    sent_at: string | null;
    contact: { name: string | null; phone: string | null } | null;
  }[]).map((r) => ({
    contactId: r.contact_id,
    contactName: r.contact?.name ?? null,
    phone: r.contact?.phone ?? null,
    status: r.status,
    whatsappMessageId: r.whatsapp_message_id,
    errorMessage: r.error_message,
    sentAt: r.sent_at,
  }));
  return { campaign: row, summary: summarizeDelivery(list), recipients: list };
}
