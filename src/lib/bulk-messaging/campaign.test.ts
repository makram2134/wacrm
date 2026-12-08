import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { createBulkCampaign, templateParamsForOffer } from './campaign';
import type { BulkCampaignInput } from './guards';

vi.mock('@/lib/whatsapp/broadcast-core', () => ({
  createBroadcast: vi.fn(),
}));

import { createBroadcast } from '@/lib/whatsapp/broadcast-core';

const mockedCreateBroadcast = vi.mocked(createBroadcast);

type Row = Record<string, unknown>;

/** Minimal Postgrest-style stub: from(table) → chainable select/insert. */
function stubDb(tables: Record<string, Row[]>) {
  const db = {
    from(table: string) {
      const rows = tables[table] ?? [];
      const eqFilters: ((r: Row) => boolean)[] = [];
      const builder: Record<string, unknown> = {
        select() {
          return builder;
        },
        // Postgrest builders are thenable — awaiting one runs the
        // query and resolves { data, error }.
        then(
          resolve: (v: { data: Row[]; error: null }) => void,
        ) {
          resolve({
            data: rows.filter((r) => eqFilters.every((f) => f(r))),
            error: null,
          });
        },
        eq(col: string, val: unknown) {
          // Fixture rows omit account_id — a filter on a column the
          // row doesn't carry passes (the real DB always has it).
          eqFilters.push((r) => !(col in r) || r[col] === val);
          return builder;
        },
        in(col: string, vals: unknown[]) {
          eqFilters.push((r) => !(col in r) || (vals as unknown[]).includes(r[col]));
          return builder;
        },
        async maybeSingle() {
          const found = rows.find((r) => eqFilters.every((f) => f(r)));
          return { data: found ?? null, error: null };
        },
        async single() {
          const found = rows.find((r) => eqFilters.every((f) => f(r)));
          return { data: found ?? null, error: null };
        },
        insert(payload: Row) {
          const inserted = { ...payload, id: 'new-id' };
          return {
            select() {
              return {
                async single() {
                  return { data: inserted, error: null };
                },
              };
            },
          };
        },
      };
      return builder;
    },
  };
  return db as unknown as SupabaseClient;
}

function input(overrides: Partial<BulkCampaignInput> = {}): BulkCampaignInput {
  return {
    title: 'TikTok Special',
    description: '1K followers at a special price.',
    templateName: 'ah_vision_offer',
    contactIds: ['c1', 'c2'],
    ...overrides,
  };
}

describe('templateParamsForOffer', () => {
  it('fills template variables from title then description', () => {
    expect(
      templateParamsForOffer('Hi {{1}}, {{2}}!', input()),
    ).toEqual(['TikTok Special', '1K followers at a special price.']);
  });

  it('returns no params for a variable-free template', () => {
    expect(templateParamsForOffer('Fixed offer text.', input())).toEqual([]);
  });
});

describe('createBulkCampaign', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedCreateBroadcast.mockResolvedValue({
      broadcastId: 'b1',
      templateName: 'ah_vision_offer',
      templateLanguage: 'en_US',
      phoneNumberId: 'pn1',
      accessToken: 'tok',
      templateRow: null,
      planned: [],
      rejected: 0,
      duplicates: 0,
    } as never);
  });

  it('refuses a PENDING template — free-form bulk text is never sent', async () => {
    const db = stubDb({
      message_templates: [{ name: 'ah_vision_offer', status: 'PENDING', body_text: 'Hi {{1}}' }],
      contacts: [{ id: 'c1', phone: '+14155550101', is_blocked: false }],
      bulk_message_opt_outs: [],
    });
    await expect(createBulkCampaign(db, 'acc1', 'u1', input())).rejects.toMatchObject({
      code: 'template_not_approved',
      status: 400,
    });
    expect(mockedCreateBroadcast).not.toHaveBeenCalled();
  });

  it('refuses when the template does not exist', async () => {
    const db = stubDb({ message_templates: [], contacts: [], bulk_message_opt_outs: [] });
    await expect(createBulkCampaign(db, 'acc1', 'u1', input())).rejects.toMatchObject({
      code: 'template_not_found',
    });
  });

  it('refuses when no selected customer can receive it', async () => {
    const db = stubDb({
      message_templates: [{ name: 'ah_vision_offer', status: 'APPROVED', body_text: 'Hi {{1}}' }],
      contacts: [{ id: 'c1', phone: '+14155550101', is_blocked: true }],
      bulk_message_opt_outs: [],
    });
    await expect(createBulkCampaign(db, 'acc1', 'u1', input())).rejects.toMatchObject({
      code: 'no_sendable_recipients',
    });
    expect(mockedCreateBroadcast).not.toHaveBeenCalled();
  });

  it('creates the broadcast for sendable contacts only and reports skips', async () => {
    const db = stubDb({
      message_templates: [{ name: 'ah_vision_offer', status: 'APPROVED', body_text: 'Hi {{1}}, {{2}}' }],
      contacts: [
        { id: 'c1', phone: '+14155550101', is_blocked: false },
        { id: 'c2', phone: '+14155550102', is_blocked: false },
        { id: 'c3', phone: '+14155550103', is_blocked: true },
      ],
      bulk_message_opt_outs: [{ contact_id: 'c2' }],
      bulk_campaigns: [],
    });
    const out = await createBulkCampaign(db, 'acc1', 'u1', input({ contactIds: ['c1', 'c2', 'c3'] }));
    expect(out.broadcastId).toBe('b1');
    expect(out.sendable).toBe(1);
    expect(out.skipped).toEqual({ blocked: 1, optedOut: 1, invalidPhone: 0, duplicates: 0 });
    expect(mockedCreateBroadcast).toHaveBeenCalledTimes(1);
    const call = mockedCreateBroadcast.mock.calls[0][3];
    expect(call.recipients).toHaveLength(1);
    expect(call.recipients[0].to).toBe('+14155550101');
    // Template variables filled from the offer.
    expect(call.recipients[0].params).toEqual(['TikTok Special', '1K followers at a special price.']);
  });

  it('flags a stored voice note as not sent', async () => {
    const db = stubDb({
      message_templates: [{ name: 'ah_vision_offer', status: 'APPROVED', body_text: 'Hi' }],
      contacts: [{ id: 'c1', phone: '+14155550101', is_blocked: false }],
      bulk_message_opt_outs: [],
      bulk_campaigns: [],
    });
    const out = await createBulkCampaign(
      db,
      'acc1',
      'u1',
      input({ voiceUrl: 'https://example.com/voice.ogg' }),
    );
    expect(out.voiceNoteStoredNotSent).toBe(true);
  });
});
