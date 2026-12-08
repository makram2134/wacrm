import { describe, it, expect } from 'vitest';

import {
  BULK_MAX_RECIPIENTS_PER_RUN,
  isTemplateSendable,
  resolveBulkRecipients,
  summarizeDelivery,
  validateBulkCampaignInput,
  type BulkCampaignInput,
} from './guards';

function baseInput(overrides: Partial<BulkCampaignInput> = {}): BulkCampaignInput {
  return {
    title: 'TikTok Special',
    description: '1K followers at a special price this week.',
    templateName: 'ah_vision_offer',
    contactIds: ['c1', 'c2'],
    ...overrides,
  };
}

describe('validateBulkCampaignInput', () => {
  it('accepts a complete offer', () => {
    expect(validateBulkCampaignInput(baseInput())).toEqual([]);
  });

  it('requires title, description and template', () => {
    const errors = validateBulkCampaignInput(
      baseInput({ title: '  ', description: '', templateName: '' }),
    );
    expect(errors.map((e) => e.code)).toEqual(
      expect.arrayContaining(['title_required', 'description_required', 'template_required']),
    );
  });

  it('requires at least one recipient', () => {
    const errors = validateBulkCampaignInput(baseInput({ contactIds: [] }));
    expect(errors.map((e) => e.code)).toContain('recipients_required');
  });

  it('caps recipients per run', () => {
    const errors = validateBulkCampaignInput(
      baseInput({ contactIds: Array.from({ length: BULK_MAX_RECIPIENTS_PER_RUN + 1 }, (_, i) => `c${i}`) }),
    );
    expect(errors.map((e) => e.code)).toContain('recipients_over_cap');
  });

  it('rejects bad image/voice/button values', () => {
    const errors = validateBulkCampaignInput(
      baseInput({
        imageUrls: ['not-a-url'],
        voiceUrl: 'ftp://x/y.ogg',
        buttons: [{ label: '', url: 'https://example.com' }],
      }),
    );
    expect(errors.map((e) => e.code)).toEqual(
      expect.arrayContaining(['invalid_image_url', 'invalid_voice_url', 'invalid_button']),
    );
  });

  it('caps images and buttons', () => {
    const errors = validateBulkCampaignInput(
      baseInput({
        imageUrls: Array.from({ length: 6 }, (_, i) => `https://example.com/${i}.jpg`),
        buttons: Array.from({ length: 4 }, (_, i) => ({ label: `B${i}`, url: 'https://example.com' })),
      }),
    );
    expect(errors.map((e) => e.code)).toEqual(
      expect.arrayContaining(['too_many_images', 'too_many_buttons']),
    );
  });
});

describe('isTemplateSendable', () => {
  it('only APPROVED templates may be sent', () => {
    expect(isTemplateSendable('APPROVED')).toBe(true);
    expect(isTemplateSendable('PENDING')).toBe(false);
    expect(isTemplateSendable('REJECTED')).toBe(false);
    expect(isTemplateSendable(null)).toBe(false);
    expect(isTemplateSendable(undefined)).toBe(false);
  });
});

describe('resolveBulkRecipients', () => {
  it('sends to valid contacts and skips blocked / opted-out / invalid / duplicates', () => {
    const out = resolveBulkRecipients([
      { id: 'a', phone: '+14155550101' },
      { id: 'b', phone: '+14155550102', isBlocked: true },
      { id: 'c', phone: '+14155550103', optedOut: true },
      { id: 'd', phone: '4155550104' },
      { id: 'e', phone: null },
      { id: 'a', phone: '+14155550101' },
    ]);
    expect(out.sendable.map((c) => c.id)).toEqual(['a']);
    expect(out.blocked.map((c) => c.id)).toEqual(['b']);
    expect(out.optedOut.map((c) => c.id)).toEqual(['c']);
    expect(out.invalidPhone.map((c) => c.id)).toEqual(['d', 'e']);
    expect(out.duplicates).toBe(1);
  });

  it('blocked wins over opted-out for the same contact', () => {
    const out = resolveBulkRecipients([
      { id: 'a', phone: '+14155550101', isBlocked: true, optedOut: true },
    ]);
    expect(out.blocked).toHaveLength(1);
    expect(out.optedOut).toHaveLength(0);
  });
});

describe('summarizeDelivery', () => {
  it('rolls recipient rows into sent/delivered/read/failed/pending', () => {
    expect(
      summarizeDelivery([
        { status: 'sent' },
        { status: 'delivered' },
        { status: 'read' },
        { status: 'failed' },
        { status: 'pending' },
        { status: 'queued' },
      ]),
    ).toEqual({ sent: 1, delivered: 1, read: 1, failed: 1, pending: 2 });
  });
});
