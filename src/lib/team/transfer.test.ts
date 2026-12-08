import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  canTransferConversation,
  executeTransfer,
  generateTransferSummary,
  listTransfers,
  validateTransferInput,
} from './transfer';

vi.mock('@/lib/ai/summary', () => ({
  summarizeConversation: vi.fn(async () => ({
    summary: 'Customer wants TikTok likes, has not ordered yet.',
    usage: null,
  })),
}));

type Row = Record<string, unknown>;

/**
 * Minimal in-memory PostgREST stand-in: supports the
 * select/eq/order/range chain the transfer module drives, plus
 * insert/update with select().single(). Missing tables error as
 * 42P01.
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
      let pendingUpdate: Row | null = null;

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
              ...row,
            };
            (tables[table] ??= []).push(full);
            return full;
          });
          pendingInsert = null;
          return inserted;
        }
        if (pendingUpdate) {
          const rows = (tables[table] ?? []).filter((row) =>
            filters.every((fn) => fn(row))
          );
          for (const row of rows) Object.assign(row, pendingUpdate);
          pendingUpdate = null;
          return rows;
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
        update(patch: Row) {
          pendingUpdate = patch;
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
const OWNER = 'user-owner';
const AGENT_A = 'user-agent-a';
const AGENT_B = 'user-agent-b';

function seedTables(): Record<string, Row[]> {
  return {
    conversations: [
      {
        id: CONV,
        account_id: ACCOUNT,
        assigned_agent_id: AGENT_A,
        status: 'open',
      },
    ],
    chat_transfers: [
      {
        id: 'tr-1',
        account_id: ACCOUNT,
        conversation_id: CONV,
        from_user_id: OWNER,
        to_user_id: AGENT_A,
        summary: 'First handover.',
        created_at: '2026-12-08T09:00:00.000Z',
      },
    ],
  };
}

describe('validateTransferInput', () => {
  it('accepts a manual summary', () => {
    const result = validateTransferInput({
      conversation_id: CONV,
      to_user_id: AGENT_B,
      summary: '  Customer waiting on price  ',
    });
    expect(result).toEqual({
      ok: true,
      transfer: {
        conversation_id: CONV,
        to_user_id: AGENT_B,
        summary: 'Customer waiting on price',
        generate_summary: false,
      },
    });
  });

  it('accepts generate_summary without a manual summary', () => {
    const result = validateTransferInput({
      conversation_id: CONV,
      to_user_id: AGENT_B,
      generate_summary: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.transfer.generate_summary).toBe(true);
      expect(result.transfer.summary).toBeNull();
    }
  });

  it('rejects a missing target and an over-long summary', () => {
    const result = validateTransferInput({
      conversation_id: CONV,
      summary: 'x'.repeat(2001),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain('to_user_id is required');
      expect(result.errors).toContain(
        'summary must be at most 2000 characters'
      );
    }
  });
});

describe('canTransferConversation', () => {
  it('lets owner and admin transfer any chat', () => {
    expect(canTransferConversation('owner', OWNER, AGENT_A)).toBe(true);
    expect(canTransferConversation('admin', OWNER, null)).toBe(true);
  });

  it('lets an agent transfer only a chat they own', () => {
    expect(canTransferConversation('agent', AGENT_A, AGENT_A)).toBe(true);
    expect(canTransferConversation('agent', AGENT_A, AGENT_B)).toBe(false);
    expect(canTransferConversation('agent', AGENT_A, null)).toBe(false);
  });

  it('never lets a viewer transfer', () => {
    expect(canTransferConversation('viewer', OWNER, OWNER)).toBe(false);
  });
});

describe('generateTransferSummary', () => {
  it('returns the one-paragraph summary from the AI summariser', async () => {
    const result = await generateTransferSummary({
      config: {} as never,
      messages: [],
    });
    expect(result.summary).toBe(
      'Customer wants TikTok likes, has not ordered yet.'
    );
    expect(result.usage).toBeNull();
  });
});

describe('executeTransfer', () => {
  it('reassigns the chat and records the transfer with its summary', async () => {
    const tables = seedTables();
    const db = createFakeDb(tables);
    const result = await executeTransfer(
      db,
      ACCOUNT,
      {
        conversation_id: CONV,
        to_user_id: AGENT_B,
        summary: 'Customer wants a callback.',
        generate_summary: false,
      },
      'Customer wants a callback.',
      AGENT_A
    );
    expect(result.rejected).toBe(false);
    expect(result.assignedAgentId).toBe(AGENT_B);
    expect(result.transfer.to_user_id).toBe(AGENT_B);
    expect(result.transfer.from_user_id).toBe(AGENT_A);
    expect(result.transfer.summary).toBe('Customer wants a callback.');
    // Only the assignee column changed on the conversation.
    const conv = tables.conversations[0];
    expect(conv?.assigned_agent_id).toBe(AGENT_B);
    expect(conv?.status).toBe('open');
    expect(tables.chat_transfers).toHaveLength(2);
  });
});

describe('listTransfers', () => {
  it('lists the account transfers newest first', async () => {
    const db = createFakeDb(seedTables());
    const transfers = await listTransfers(db, ACCOUNT, CONV);
    expect(transfers.map((t) => t.id)).toEqual(['tr-1']);
  });

  it('reads as an empty list when the table is missing', async () => {
    const db = createFakeDb(seedTables(), new Set(['chat_transfers']));
    expect(await listTransfers(db, ACCOUNT)).toEqual([]);
  });
});
