// ============================================================
// Bulk messaging guards (Feature 7).
//
// Pure validation + policy enforcement for bulk campaigns, so the
// rules are unit-testable without a database or a Meta call:
//
//   1. A bulk send is ALWAYS a template send. Business-initiated
//      messages outside the 24-hour customer-service window may
//      only go out as an APPROVED WhatsApp template — free-form
//      text is refused, never silently downgraded.
//   2. Blocked contacts and opted-out contacts never receive a
//      bulk message. They are reported as `skipped`, not failed.
//   3. One run is capped (BULK_MAX_RECIPIENTS_PER_RUN) so a single
//      click cannot fan out past the broadcast pipeline's budget
//      or Meta's throughput expectations. Larger audiences must be
//      split into several campaigns.
//   4. The offer itself is validated (title + description +
//      template) before anything is persisted or sent.
//
// What this module CANNOT enforce (honest limits — see the
// campaign service + final report): Meta-side per-template and
// per-number throughput limits, the account's messaging tier,
// and whether a customer actually consented off-platform. The
// opt-out table records in-app opt-outs only; consent given or
// withdrawn outside wacrm (e.g. a customer replying STOP in
// WhatsApp) is not visible here unless it is recorded.
// ============================================================

/** Max recipients in a single bulk campaign run. Matches the
 *  broadcast pipeline's own per-request cap (broadcast-core). */
export const BULK_MAX_RECIPIENTS_PER_RUN = 1000;

export const BULK_MAX_TITLE_LENGTH = 120;
export const BULK_MAX_DESCRIPTION_LENGTH = 2000;
export const BULK_MAX_BUTTONS = 3;
export const BULK_MAX_IMAGES = 5;

export interface BulkCampaignInput {
  /** Campaign / offer title shown in the builder + preview. */
  title: string;
  /** Full offer description rendered into the template body param. */
  description: string;
  /** Name of the APPROVED Meta template to send. */
  templateName: string;
  /** Template language, e.g. 'en_US'. Defaults to 'en_US'. */
  templateLanguage?: string | null;
  /** Contact ids selected on the Contacts page. */
  contactIds: string[];
  /** Public image URLs attached to the offer (preview + template
   *  media header when the template supports one). */
  imageUrls?: string[];
  /** Public URL of an attached voice note (OGG/Opus). Sent as a
   *  follow-up audio message only inside the 24h window — see
   *  the campaign service; never as a business-initiated message. */
  voiceUrl?: string | null;
  /** Offer buttons/links (label + url). Rendered in the preview;
   *  only sent when the chosen template defines URL buttons. */
  buttons?: { label: string; url: string }[];
}

export interface BulkValidationError {
  code: string;
  message: string;
}

export interface BulkRecipientCandidate {
  id: string;
  phone: string | null;
  /** Set by the WhatsApp block flow (migration 067). */
  isBlocked?: boolean | null;
  /** True when the contact opted out of bulk messages. */
  optedOut?: boolean | null;
}

export interface ResolvedBulkRecipients {
  /** Contacts that will receive the template. */
  sendable: BulkRecipientCandidate[];
  /** Blocked contacts — skipped, never sent. */
  blocked: BulkRecipientCandidate[];
  /** Opted-out contacts — skipped, never sent. */
  optedOut: BulkRecipientCandidate[];
  /** Contacts with no usable international phone — skipped. */
  invalidPhone: BulkRecipientCandidate[];
  /** Duplicate contact ids collapsed to one send. */
  duplicates: number;
}

const URL_RE = /^https?:\/\/\S+$/i;

/** Validate the builder input. Returns a list of errors (empty = ok). */
export function validateBulkCampaignInput(
  input: BulkCampaignInput,
): BulkValidationError[] {
  const errors: BulkValidationError[] = [];
  const title = (input.title ?? '').trim();
  const description = (input.description ?? '').trim();
  const templateName = (input.templateName ?? '').trim();

  if (!title) {
    errors.push({ code: 'title_required', message: 'Offer title is required.' });
  } else if (title.length > BULK_MAX_TITLE_LENGTH) {
    errors.push({
      code: 'title_too_long',
      message: `Offer title must be ${BULK_MAX_TITLE_LENGTH} characters or fewer.`,
    });
  }
  if (!description) {
    errors.push({
      code: 'description_required',
      message: 'Offer description is required.',
    });
  } else if (description.length > BULK_MAX_DESCRIPTION_LENGTH) {
    errors.push({
      code: 'description_too_long',
      message: `Offer description must be ${BULK_MAX_DESCRIPTION_LENGTH} characters or fewer.`,
    });
  }
  if (!templateName) {
    errors.push({
      code: 'template_required',
      message: 'An approved WhatsApp template is required — free-form bulk text is not sent.',
    });
  }
  if (!Array.isArray(input.contactIds) || input.contactIds.length === 0) {
    errors.push({
      code: 'recipients_required',
      message: 'Select at least one customer to send to.',
    });
  } else if (input.contactIds.length > BULK_MAX_RECIPIENTS_PER_RUN) {
    errors.push({
      code: 'recipients_over_cap',
      message: `A bulk campaign is capped at ${BULK_MAX_RECIPIENTS_PER_RUN} recipients per run; split larger audiences into several campaigns.`,
    });
  }
  const images = input.imageUrls ?? [];
  if (images.length > BULK_MAX_IMAGES) {
    errors.push({
      code: 'too_many_images',
      message: `At most ${BULK_MAX_IMAGES} images per offer.`,
    });
  }
  for (const url of images) {
    if (typeof url !== 'string' || !URL_RE.test(url)) {
      errors.push({ code: 'invalid_image_url', message: `Invalid image URL: ${url}` });
      break;
    }
  }
  if (input.voiceUrl && (typeof input.voiceUrl !== 'string' || !URL_RE.test(input.voiceUrl))) {
    errors.push({ code: 'invalid_voice_url', message: 'Invalid voice message URL.' });
  }
  const buttons = input.buttons ?? [];
  if (buttons.length > BULK_MAX_BUTTONS) {
    errors.push({
      code: 'too_many_buttons',
      message: `At most ${BULK_MAX_BUTTONS} buttons per offer.`,
    });
  }
  for (const b of buttons) {
    if (!b?.label?.trim() || !b?.url || !URL_RE.test(b.url)) {
      errors.push({
        code: 'invalid_button',
        message: 'Each button needs a label and a valid https URL.',
      });
      break;
    }
  }
  return errors;
}

/** Is this template row sendable as a bulk template? Only APPROVED. */
export function isTemplateSendable(status: string | null | undefined): boolean {
  return status === 'APPROVED';
}

/**
 * Split selected contacts into sendable vs skipped, applying the
 * policy guards. Order of checks: duplicate → blocked → opted-out →
 * invalid phone. A contact is messaged at most once per campaign.
 */
export function resolveBulkRecipients(
  candidates: BulkRecipientCandidate[],
): ResolvedBulkRecipients {
  const seen = new Set<string>();
  const sendable: BulkRecipientCandidate[] = [];
  const blocked: BulkRecipientCandidate[] = [];
  const optedOut: BulkRecipientCandidate[] = [];
  const invalidPhone: BulkRecipientCandidate[] = [];
  let duplicates = 0;

  for (const c of candidates) {
    if (seen.has(c.id)) {
      duplicates += 1;
      continue;
    }
    seen.add(c.id);
    if (c.isBlocked) {
      blocked.push(c);
      continue;
    }
    if (c.optedOut) {
      optedOut.push(c);
      continue;
    }
    const phone = (c.phone ?? '').trim();
    if (!phone.startsWith('+') || phone.replace(/\D/g, '').length < 7) {
      invalidPhone.push(c);
      continue;
    }
    sendable.push(c);
  }
  return { sendable, blocked, optedOut, invalidPhone, duplicates };
}

/**
 * Per-recipient delivery roll-up for a campaign, read off the
 * broadcast_recipients rows the broadcast pipeline maintains
 * (statuses are advanced by Meta delivery/read webhooks).
 */
export function summarizeDelivery(
  rows: { status: string }[],
): { sent: number; delivered: number; read: number; failed: number; pending: number } {
  const out = { sent: 0, delivered: 0, read: 0, failed: 0, pending: 0 };
  for (const r of rows) {
    switch (r.status) {
      case 'sent':
        out.sent += 1;
        break;
      case 'delivered':
        out.delivered += 1;
        break;
      case 'read':
        out.read += 1;
        break;
      case 'failed':
        out.failed += 1;
        break;
      default:
        out.pending += 1;
    }
  }
  return out;
}
