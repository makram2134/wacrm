import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  isAuditScore,
  listAuditScores,
  listRecentAiReplies,
  pickAuditSample,
  recordAuditScore,
  seededRandom,
  summarizeAuditScores,
  validateAuditScoreInput,
  type AiReplyCandidate,
} from './quality-audit';

type Row = Record<string, unknown>;

/**
 * Minimal in-memory PostgREST stand-in: supports the
 * select/eq/in/order/range chain the audit module drives, plus
 * insert/upsert with select().single() and maybeSingle(). Missing
 * tables error as 42P01.
 */
function createFakeDb(
  tables: Record<string, Row[]>,
  missingTables: Set<string> = new Set()
): SupabaseClient {
  let seq = 0;
  const db = {
    from(table: string) {
      const filters: ((row: Row) => boolean)[] = [];
      let orderBy: string | null = null;
      let orderAsc = true;
      let window: [number, number] | null = null;
      let pendingInsert: Row[] | null = null;
      let pendingUpsert: { rows: Row[]; onConflict: string } | null = null;

      function run(): {
        data: Row[] | null;
        error: { message: string; code?: string } | null;
      } {
        if (missingTables.has(table)) {
          return {
            data: null,
            error: {
              message: `relation "public.${table}" does not exist`,
              code: '42P01',
            },
          };
        }
        let rows = (tables[table] ?? []).filter((row) =>
          filters.every((fn) => fn(row))
        );
        if (orderBy) {
          rows = [...rows].sort((a, b) => {
            const av = a[orderBy as string];
            const bv = b[orderBy as string];
            if (av === bv) return 0;
            if (av === null || av === undefined) return 1;
            if (bv === null || bv === undefined) return -1;
            return (orderAsc ? 1 : -1) * String(av).localeCompare(String(bv));
          });
        }
        if (window) rows = rows.slice(window[0], window[1] + 1);
        return { data: rows, error: null };
      }

      function applyWrite(): Row[] {
        if (pendingInsert) {
          const inserted = pendingInsert.map((row) => {
            const full: Row = {
              id: `gen-${++seq}`,
              created_at: '2026-12-08T12:00:00.000Z',
              updated_at: '2026-12-08T12:00:00.000Z',
              ...row,
            };
            (tables[table] ??= []).push(full);
            return full;
          });
          pendingInsert = null;
          return inserted;
        }
        if (pendingUpsert) {
          const keys = pendingUpsert.onConflict
            .split(',')
            .map((k) => k.trim());
          const out: Row[] = [];
          for (const row of pendingUpsert.rows) {
            const existing = (tables[table] ?? []).find((r) =>
              keys.every((k) => r[k] === row[k])
            );
            if (existing) {
              Object.assign(existing, row, {
                updated_at: '2026-12-08T12:00:00.000Z',
              });
              out.push(existing);
            } else {
              const full: Row = {
                id: `gen-${++seq}`,
                created_at: '2026-12-08T12:00:00.000Z',
                updated_at: '2026-12-08T12:00:00.000Z',
                ...row,
              };
              (tables[table] ??= []).push(full);
              out.push(full);
            }
          }
          pendingUpsert = null;
          return out;
        }
        return run().data ?? [];
      }

      const builder = {
        select() {
          return builder;
        },
        eq(col: string, value: unknown) {
          filters.push((row) => row[col] === value);
          return builder;
        },
        in(col: string, values: unknown[]) {
          filters.push((row) => values.includes(row[col]));
          return builder;
        },
        order(col: string, opts: { ascending: boolean }) {
          orderBy = col;
          orderAsc = opts.ascending;
          return builder;
        },
        range(from: number, to: number) {
          window = [from, to];
          return builder;
        },
        insert(rows: Row | Row[]) {
          pendingInsert = Array.isArray(rows) ? rows : [rows];
          return builder;
        },
        upsert(rows: Row | Row[], opts: { onConflict: string }) {
          pendingUpsert = {
            rows: Array.isArray(rows) ? rows : [rows],
            onConflict: opts.onConflict,
          };
          return builder;
        },
        async single() {
          const data = applyWrite();
          if (data.length === 0) {
            return {
              data: null,
              error: { message: 'No rows found', code: 'PGRST116' },
            };
          }
          return { data: data[0], error: null };
        },
        async maybeSingle() {
          const { data, error } = run();
          if (error) return { data: null, error };
          if ((data ?? []).length > 1) {
            return {
              data: null,
              error: { message: 'Multiple rows', code: 'PGRST116' },
            };
          }
          return { data: data?.[0] ?? null, error: null };
        },
        then(
          resolve: (value: {
            data: Row[] | null;
            error: { message: string; code?: string } | null;
          }) => void,
          reject: (reason: unknown) => void
        ) {
          try {
            resolve({ data: applyWrite(), error: null });
          } catch (err) {
            reject(err);
          }
        },
      };
      return builder;
    },
  };
  return db as unknown as SupabaseClient;
}

const ACCOUNT = 'acct-1';
const CONV = 'conv-1';
const CONV_OTHER_ACCOUNT = 'conv-2';
const REVIEWER = 'user-reviewer';

function seedTables(): Record<string, Row[]> {
  return {
    conversations: [
      { id: CONV, account_id: ACCOUNT },
      { id: CONV_OTHER_ACCOUNT, account_id: 'acct-2' },
    ],
    messages: [
      {
        id: 'msg-ai-1',
        conversation_id: CONV,
        content_text: 'Hello! How can I help?',
        content_type: 'text',
        status: 'read',
        ai_generated: true,
        created_at: '2026-12-08T10:00:00.000Z',
      },
      {
        id: 'msg-ai-2',
        conversation_id: CONV,
        content_text: 'The price is Rs 150.',
        content_type: 'text',
        status: 'sent',
        ai_generated: true,
        created_at: '2026-12-08T11:00:00.000Z',
      },
      {
        id: 'msg-ai-failed',
        conversation_id: CONV,
        content_text: 'Never delivered.',
        content_type: 'text',
        status: 'failed',
        ai_generated: true,
        created_at: '2026-12-08T12:00:00.000Z',
      },
      {
        id: 'msg-ai-image',
        conversation_id: CONV,
        content_text: null,
        content_type: 'image',
        status: 'sent',
        ai_generated: true,
        created_at: '2026-12-08T12:30:00.000Z',
      },
      {
        id: 'msg-human',
        conversation_id: CONV,
        content_text: 'Thanks!',
        content_type: 'text',
        status: 'sent',
        ai_generated: false,
        created_at: '2026-12-08T13:00:00.000Z',
      },
      {
        id: 'msg-ai-other',
        conversation_id: CONV_OTHER_ACCOUNT,
        content_text: 'Other account reply.',
        content_type: 'text',
        status: 'sent',
        ai_generated: true,
        created_at: '2026-12-08T14:00:00.000Z',
      },
    ],
    quality_audits: [
      {
        id: 'audit-1',
        account_id: ACCOUNT,
        message_id: 'msg-ai-1',
        conversation_id: CONV,
        reviewer_user_id: REVIEWER,
        score: 4,
        notes: 'Good tone.',
        created_at: '2026-12-08T15:00:00.000Z',
        updated_at: '2026-12-08T15:00:00.000Z',
      },
    ],
  };
}

function candidates(n: number): AiReplyCandidate[] {
  return Array.from({ length: n }, (_, i) => ({
    message_id: `msg-${i}`,
    conversation_id: CONV,
    content_text: `Reply ${i}`,
    created_at: `2026-12-08T10:${String(i).padStart(2, '0')}:00.000Z`,
  }));
}

describe('validateAuditScoreInput', () => {
  it('accepts a valid score with notes', () => {
    expect(
      validateAuditScoreInput({
        message_id: 'msg-ai-1',
        conversation_id: CONV,
        score: 5,
        notes: 'Perfect.',
      })
    ).toEqual({
      ok: true,
      audit: {
        message_id: 'msg-ai-1',
        conversation_id: CONV,
        score: 5,
        notes: 'Perfect.',
      },
    });
  });

  it('rejects scores outside 1–5 and non-integers', () => {
    for (const bad of [0, 6, 3.5, '4', null]) {
      const result = validateAuditScoreInput({
        message_id: 'msg-ai-1',
        conversation_id: CONV,
        score: bad,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors).toContain('score must be an integer from 1 to 5');
      }
    }
  });

  it('rejects missing ids and over-long notes', () => {
    const result = validateAuditScoreInput({
      score: 3,
      notes: 'x'.repeat(1001),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain('message_id is required');
      expect(result.errors).toContain('conversation_id is required');
      expect(result.errors).toContain('notes must be at most 1000 characters');
    }
  });
});

describe('isAuditScore', () => {
  it('accepts 1–5 integers only', () => {
    expect(isAuditScore(1)).toBe(true);
    expect(isAuditScore(5)).toBe(true);
    expect(isAuditScore(0)).toBe(false);
    expect(isAuditScore(6)).toBe(false);
    expect(isAuditScore(2.5)).toBe(false);
  });
});

describe('seededRandom / pickAuditSample', () => {
  it('is deterministic for the same seed', () => {
    const a = seededRandom('audit-2026-12-08');
    const b = seededRandom('audit-2026-12-08');
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });

  it('draws distinct, deterministic samples', () => {
    const pool = candidates(20);
    const first = pickAuditSample(pool, 5, 'seed-1');
    const second = pickAuditSample(pool, 5, 'seed-1');
    expect(first).toEqual(second);
    expect(first).toHaveLength(5);
    expect(new Set(first.map((c) => c.message_id)).size).toBe(5);
  });

  it('returns a different sample for a different seed', () => {
    const pool = candidates(20);
    const a = pickAuditSample(pool, 5, 'seed-1');
    const b = pickAuditSample(pool, 5, 'seed-2');
    expect(a).not.toEqual(b);
  });

  it('dedupes the pool and caps at its size', () => {
    const pool = [...candidates(3), candidates(3)[0] as AiReplyCandidate];
    expect(pickAuditSample(pool, 10, 'seed-1')).toHaveLength(3);
  });

  it('returns an empty sample for count 0', () => {
    expect(pickAuditSample(candidates(5), 0, 'seed-1')).toEqual([]);
  });
});

describe('listRecentAiReplies', () => {
  it('returns only delivered text AI replies from this account, newest first', async () => {
    const db = createFakeDb(seedTables());
    const replies = await listRecentAiReplies(db, ACCOUNT);
    expect(replies.map((r) => r.message_id)).toEqual([
      'msg-ai-2',
      'msg-ai-1',
    ]);
  });

  it('scopes the pool to the requested account', async () => {
    const db = createFakeDb(seedTables());
    const replies = await listRecentAiReplies(db, 'acct-2');
    expect(replies.map((r) => r.message_id)).toEqual(['msg-ai-other']);
  });
});

describe('recordAuditScore', () => {
  it('stores a score for an AI reply', async () => {
    const tables = seedTables();
    const db = createFakeDb(tables);
    const audit = await recordAuditScore(db, ACCOUNT, REVIEWER, {
      message_id: 'msg-ai-2',
      conversation_id: CONV,
      score: 5,
      notes: 'Spot on.',
    });
    expect(audit.score).toBe(5);
    expect(audit.reviewer_user_id).toBe(REVIEWER);
    expect(tables.quality_audits).toHaveLength(2);
  });

  it('revises the same reviewer’s score instead of duplicating it', async () => {
    const tables = seedTables();
    const db = createFakeDb(tables);
    await recordAuditScore(db, ACCOUNT, REVIEWER, {
      message_id: 'msg-ai-1',
      conversation_id: CONV,
      score: 2,
      notes: 'On second look, wrong price.',
    });
    expect(tables.quality_audits).toHaveLength(1);
    expect(tables.quality_audits[0]?.score).toBe(2);
  });

  it('refuses to score a human message', async () => {
    const db = createFakeDb(seedTables());
    await expect(
      recordAuditScore(db, ACCOUNT, REVIEWER, {
        message_id: 'msg-human',
        conversation_id: CONV,
        score: 1,
      })
    ).rejects.toThrow('not an AI reply');
  });

  it('refuses to score an AI reply from another account', async () => {
    const db = createFakeDb(seedTables());
    await expect(
      recordAuditScore(db, ACCOUNT, REVIEWER, {
        message_id: 'msg-ai-other',
        conversation_id: CONV_OTHER_ACCOUNT,
        score: 1,
      })
    ).rejects.toThrow('not an AI reply');
  });
});

describe('listAuditScores / summarizeAuditScores', () => {
  it('lists scores newest first and reads empty when the table is missing', async () => {
    const db = createFakeDb(seedTables());
    const scores = await listAuditScores(db, ACCOUNT);
    expect(scores.map((s) => s.id)).toEqual(['audit-1']);
    const missing = createFakeDb(seedTables(), new Set(['quality_audits']));
    expect(await listAuditScores(db, ACCOUNT)).toHaveLength(1);
    expect(await listAuditScores(missing, ACCOUNT)).toEqual([]);
  });

  it('rolls scores up to a count, average and distribution', () => {
    const summary = summarizeAuditScores([
      { score: 5 } as never,
      { score: 4 } as never,
      { score: 4 } as never,
      { score: 2 } as never,
    ]);
    expect(summary.count).toBe(4);
    expect(summary.average).toBe(3.8);
    expect(summary.distribution).toEqual({ 1: 0, 2: 1, 3: 0, 4: 2, 5: 1 });
  });

  it('reports null average when nothing is scored', () => {
    expect(summarizeAuditScores([])).toEqual({
      count: 0,
      average: null,
      distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
    });
  });
});
