import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  createTicket,
  getTicket,
  isTicketStatus,
  listTickets,
  updateTicketStatus,
  validateTicketInput,
} from './tickets';

type Row = Record<string, unknown>;

/**
 * Minimal in-memory PostgREST stand-in: supports the
 * select/eq/order/range chain `fetchAllPages` drives, plus
 * insert/update with select().single() and maybeSingle().
 * `then` resolves `{ data, error }` like the real client.
 * Missing tables error as 42P01.
 */
function createFakeDb(
  tables: Record<string, Row[]>,
  missingTables: Set<string> = new Set()
): SupabaseClient {
  let seq = 0;
  const db = {
    from(table: string) {
      const filters: ((row: Row) => boolean)[] = [];
      let cols = '*';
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
          const targets = (tables[table] ?? []).filter((row) =>
            filters.every((fn) => fn(row))
          );
          for (const row of targets) Object.assign(row, pendingUpdate);
          pendingUpdate = null;
          return targets;
        }
        return run().data ?? [];
      }

      const builder: Record<string, unknown> = {
        select(columns: string) {
          cols = columns;
          void cols;
          return builder;
        },
        eq(col: string, value: unknown) {
          filters.push((row) => row[col] === value);
          return builder;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          orderBy = col;
          orderAsc = opts?.ascending !== false;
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
        single() {
          if (missingTables.has(table)) {
            return Promise.resolve({
              data: null,
              error: {
                message: `relation "public.${table}" does not exist`,
                code: '42P01',
              },
            });
          }
          const written = applyWrite();
          const first = written[0] ?? null;
          return Promise.resolve({
            data: first,
            error: first
              ? null
              : { message: 'No rows found', code: 'PGRST116' },
          });
        },
        maybeSingle() {
          if (missingTables.has(table)) {
            return Promise.resolve({
              data: null,
              error: {
                message: `relation "public.${table}" does not exist`,
                code: '42P01',
              },
            });
          }
          const written = applyWrite();
          return Promise.resolve({ data: written[0] ?? null, error: null });
        },
        then<R>(resolve: (result: unknown) => R) {
          return Promise.resolve(resolve(run()));
        },
      };
      return builder;
    },
  };
  return db as unknown as SupabaseClient;
}

function baseTables(): Record<string, Row[]> {
  return {
    support_tickets: [
      {
        id: 't1',
        account_id: 'a1',
        contact_id: 'c1',
        conversation_id: 'conv1',
        title: 'Late delivery',
        status: 'open',
        created_at: '2026-12-08T09:00:00.000Z',
        resolved_at: null,
      },
      {
        id: 't2',
        account_id: 'a1',
        contact_id: 'c2',
        conversation_id: null,
        title: 'Wrong item',
        status: 'resolved',
        created_at: '2026-12-07T09:00:00.000Z',
        resolved_at: '2026-12-07T12:00:00.000Z',
      },
      {
        id: 't3',
        account_id: 'a2',
        contact_id: 'c9',
        conversation_id: null,
        title: 'Other account',
        status: 'open',
        created_at: '2026-12-08T09:00:00.000Z',
        resolved_at: null,
      },
    ],
  };
}

describe('validateTicketInput', () => {
  it('accepts a full payload', () => {
    expect(
      validateTicketInput({
        contact_id: 'c1',
        conversation_id: 'conv1',
        title: '  Late delivery  ',
      })
    ).toEqual({
      ok: true,
      ticket: {
        contact_id: 'c1',
        conversation_id: 'conv1',
        title: 'Late delivery',
      },
    });
  });

  it('conversation_id is optional', () => {
    expect(validateTicketInput({ contact_id: 'c1', title: 'Hi' })).toEqual({
      ok: true,
      ticket: { contact_id: 'c1', conversation_id: null, title: 'Hi' },
    });
  });

  it('rejects a missing title and contact', () => {
    const result = validateTicketInput({ title: '   ' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain('title is required');
      expect(result.errors).toContain('contact_id is required');
    }
  });

  it('rejects a non-object payload', () => {
    expect(validateTicketInput('nope')).toEqual({
      ok: false,
      errors: ['ticket must be a JSON object'],
    });
  });
});

describe('isTicketStatus', () => {
  it('accepts the three statuses and rejects the rest', () => {
    expect(isTicketStatus('open')).toBe(true);
    expect(isTicketStatus('in_progress')).toBe(true);
    expect(isTicketStatus('resolved')).toBe(true);
    expect(isTicketStatus('closed')).toBe(false);
    expect(isTicketStatus(null)).toBe(false);
  });
});

describe('listTickets', () => {
  it('lists the account tickets newest first', async () => {
    const db = createFakeDb(baseTables());
    const rows = await listTickets(db, 'a1');
    expect(rows.map((r) => r.id)).toEqual(['t1', 't2']);
  });

  it('filters by status', async () => {
    const db = createFakeDb(baseTables());
    const rows = await listTickets(db, 'a1', 'resolved');
    expect(rows.map((r) => r.id)).toEqual(['t2']);
  });

  it('missing table reads as an empty list', async () => {
    const db = createFakeDb(baseTables(), new Set(['support_tickets']));
    expect(await listTickets(db, 'a1')).toEqual([]);
  });
});

describe('createTicket / getTicket / updateTicketStatus', () => {
  it('creates an open ticket', async () => {
    const db = createFakeDb(baseTables());
    const ticket = await createTicket(db, 'a1', {
      contact_id: 'c3',
      conversation_id: null,
      title: 'Refund question',
    });
    expect(ticket.status).toBe('open');
    expect(ticket.title).toBe('Refund question');
    expect(ticket.account_id).toBe('a1');
  });

  it('getTicket returns null for another account', async () => {
    const db = createFakeDb(baseTables());
    expect(await getTicket(db, 'a1', 't3')).toBeNull();
    expect((await getTicket(db, 'a1', 't1'))?.title).toBe('Late delivery');
  });

  it('resolving stamps resolved_at; reopening clears it', async () => {
    const db = createFakeDb(baseTables());
    const now = new Date('2026-12-08T12:00:00.000Z');
    const resolved = await updateTicketStatus(db, 'a1', 't1', 'resolved', now);
    expect(resolved?.status).toBe('resolved');
    expect(resolved?.resolved_at).toBe('2026-12-08T12:00:00.000Z');
    const reopened = await updateTicketStatus(db, 'a1', 't1', 'open', now);
    expect(reopened?.status).toBe('open');
    expect(reopened?.resolved_at).toBeNull();
  });

  it('updating a missing ticket returns null', async () => {
    const db = createFakeDb(baseTables());
    expect(await updateTicketStatus(db, 'a1', 'nope', 'resolved')).toBeNull();
  });
});
