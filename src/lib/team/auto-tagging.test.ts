import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  AUTO_TAGS,
  applyAutoTags,
  classifyMessageTags,
  classifyTagsWithAi,
  isAutoTag,
  isPaymentConfirmation,
  parseAiTagResponse,
} from './auto-tagging';

type Row = Record<string, unknown>;

/**
 * Minimal in-memory PostgREST stand-in supporting only the chains
 * applyAutoTags drives: select/eq/maybeSingle and
 * insert/select/maybeSingle, with a 23505 on duplicate
 * (contact_id, tag_id) in contact_tags.
 */
function createFakeDb(tables: Record<string, Row[]>): SupabaseClient {
  let seq = 0;
  const db = {
    from(table: string) {
      const filters: ((row: Row) => boolean)[] = [];
      let pendingInsert: Row | null = null;

      const builder: Record<string, unknown> = {
        select() {
          return builder;
        },
        eq(col: string, value: unknown) {
          filters.push((row) => row[col] === value);
          return builder;
        },
        insert(row: Row) {
          pendingInsert = { ...row, id: `id-${++seq}` };
          return builder;
        },
        async maybeSingle() {
          const rows = tables[table] ?? [];
          if (pendingInsert) {
            const row = pendingInsert;
            pendingInsert = null;
            if (table === 'contact_tags') {
              const dup = rows.some(
                (r) =>
                  r.contact_id === row.contact_id && r.tag_id === row.tag_id,
              );
              if (dup) {
                return {
                  data: null,
                  error: { message: 'duplicate key', code: '23505' },
                };
              }
            }
            rows.push(row);
            return { data: row, error: null };
          }
          const found = rows.find((row) =>
            filters.every((fn) => fn(row)),
          );
          return { data: found ?? null, error: null };
        },
      };
      return builder;
    },
  };
  return db as unknown as SupabaseClient;
}

const CONTACT_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';

describe('classifyMessageTags', () => {
  it('tags a price question (English + Roman Urdu)', () => {
    expect(classifyMessageTags('price kya hai?')).toContain('price_question');
    expect(classifyMessageTags('How much is the TikTok 1K package?')).toContain(
      'price_question',
    );
  });

  it('tags an order intent', () => {
    expect(classifyMessageTags('mujhe TikTok likes chahiye')).toContain('order');
    expect(classifyMessageTags('I want to place an order')).toContain('order');
  });

  it('tags a complaint', () => {
    expect(classifyMessageTags('likes abhi tak nahi mile, ghalat hai')).toContain(
      'complaint',
    );
  });

  it('tags delivery questions', () => {
    expect(classifyMessageTags('delivery kab tak hogi?')).toContain('delivery');
  });

  it('tags refund requests', () => {
    expect(classifyMessageTags('refund chahiye, paisa wapis karo')).toContain(
      'refund',
    );
  });

  it('tags a greeting only', () => {
    expect(classifyMessageTags('Assalam o Alaikum')).toEqual(['greeting']);
  });

  it('returns [] for empty text', () => {
    expect(classifyMessageTags('   ')).toEqual([]);
  });

  it('can return several tags for one message', () => {
    const tags = classifyMessageTags('price kya hai, order karna hai');
    expect(tags).toContain('price_question');
    expect(tags).toContain('order');
  });
});

describe('isPaymentConfirmation', () => {
  it('matches "payment kar di hai" and "screenshot bhej di"', () => {
    expect(isPaymentConfirmation('payment kar di hai')).toBe(true);
    expect(isPaymentConfirmation('screenshot bhej di hai')).toBe(true);
    expect(isPaymentConfirmation('paisa de diya')).toBe(true);
  });

  it('does not match a payment-method question', () => {
    expect(isPaymentConfirmation('payment kaise karun?')).toBe(false);
    expect(isPaymentConfirmation('JazzCash number kya hai?')).toBe(false);
  });

  it('classifies a payment confirmation as payment_confirmation', () => {
    expect(classifyMessageTags('payment kar di hai, screenshot bhej di')).toContain(
      'payment_confirmation',
    );
  });
});

describe('parseAiTagResponse', () => {
  it('parses a bare JSON array and drops unknown tags', () => {
    expect(parseAiTagResponse('["order", "bogus", "price_question"]')).toEqual([
      'order',
      'price_question',
    ]);
  });

  it('parses an object with a tags array', () => {
    expect(parseAiTagResponse('{"tags": ["complaint"]}')).toEqual(['complaint']);
  });

  it('fishes an array out of fenced prose', () => {
    expect(parseAiTagResponse('Sure! ```json\n["delivery"]\n```')).toEqual([
      'delivery',
    ]);
  });

  it('returns [] for prose, malformed JSON, or an empty array', () => {
    expect(parseAiTagResponse('looks like an order to me')).toEqual([]);
    expect(parseAiTagResponse('not json at all')).toEqual([]);
    expect(parseAiTagResponse('[]')).toEqual([]);
  });

  it('returns tags in vocabulary order', () => {
    expect(parseAiTagResponse('["refund", "order"]')).toEqual([
      'order',
      'refund',
    ]);
  });
});

describe('classifyTagsWithAi', () => {
  it('prefers AI tags when the model returns valid ones', async () => {
    const tags = await classifyTagsWithAi(
      async () => '["complaint"]',
      'price kya hai?',
    );
    expect(tags).toEqual(['complaint']);
  });

  it('falls back to rules when the AI returns nothing parseable', async () => {
    const tags = await classifyTagsWithAi(
      async () => 'no tags here',
      'price kya hai?',
    );
    expect(tags).toContain('price_question');
  });

  it('falls back to rules when the generator throws', async () => {
    const tags = await classifyTagsWithAi(async () => {
      throw new Error('provider down');
    }, 'delivery kab hogi?');
    expect(tags).toContain('delivery');
  });
});

describe('isAutoTag / AUTO_TAGS', () => {
  it('every vocabulary entry passes isAutoTag', () => {
    for (const tag of AUTO_TAGS) expect(isAutoTag(tag)).toBe(true);
    expect(isAutoTag('bogus')).toBe(false);
    expect(isAutoTag(null)).toBe(false);
  });
});

describe('applyAutoTags', () => {
  it('creates missing tag rows and links them to the contact', async () => {
    const db = createFakeDb({
      contacts: [{ id: CONTACT_ID, account_id: ACCOUNT_ID }],
      tags: [],
      contact_tags: [],
    });

    const result = await applyAutoTags(db, {
      accountId: ACCOUNT_ID,
      contactId: CONTACT_ID,
      messageText: 'kitne ka hai? order karna hai',
    });

    expect(result.applied).toEqual(['price_question', 'order']);
    expect(result.failed).toEqual([]);
  });

  it('reuses an existing tag row and reports a duplicate link as alreadyPresent', async () => {
    const db = createFakeDb({
      contacts: [{ id: CONTACT_ID, account_id: ACCOUNT_ID }],
      tags: [{ id: 'tag-1', account_id: ACCOUNT_ID, name: 'order' }],
      contact_tags: [{ contact_id: CONTACT_ID, tag_id: 'tag-1' }],
    });

    const result = await applyAutoTags(db, {
      accountId: ACCOUNT_ID,
      contactId: CONTACT_ID,
      messageText: 'order karna hai',
    });

    expect(result.applied).toEqual([]);
    expect(result.alreadyPresent).toEqual(['order']);
  });

  it('tags a payment confirmation without consuming anything (no error, tag applied)', async () => {
    const db = createFakeDb({
      contacts: [{ id: CONTACT_ID, account_id: ACCOUNT_ID }],
      tags: [],
      contact_tags: [],
    });

    const result = await applyAutoTags(db, {
      accountId: ACCOUNT_ID,
      contactId: CONTACT_ID,
      messageText: 'payment kar di hai, screenshot bhej di',
    });

    expect(result.applied).toEqual(['payment_confirmation']);
  });

  it('rejects a non-UUID contact id with 400', async () => {
    const db = createFakeDb({ contacts: [], tags: [], contact_tags: [] });
    await expect(
      applyAutoTags(db, {
        accountId: ACCOUNT_ID,
        contactId: 'not-a-uuid',
        messageText: 'hello',
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('rejects a contact from another account with 404', async () => {
    const db = createFakeDb({ contacts: [], tags: [], contact_tags: [] });
    await expect(
      applyAutoTags(db, {
        accountId: ACCOUNT_ID,
        contactId: CONTACT_ID,
        messageText: 'hello',
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('applies caller-supplied tags instead of classifying', async () => {
    const db = createFakeDb({
      contacts: [{ id: CONTACT_ID, account_id: ACCOUNT_ID }],
      tags: [],
      contact_tags: [],
    });

    const result = await applyAutoTags(db, {
      accountId: ACCOUNT_ID,
      contactId: CONTACT_ID,
      messageText: 'unrelated text',
      tags: ['support'],
    });

    expect(result.applied).toEqual(['support']);
  });
});
