import { describe, it, expect, vi } from 'vitest';

import { listAuditLog, logAudit } from './audit-log';

/** Minimal chainable fake of the Supabase query builder. */
function fakeDb(impl: { insert?: unknown; select?: unknown }) {
  const insertChain = {
    select: vi.fn(() => ({
      maybeSingle: vi.fn(
        async () => impl.insert ?? { data: null, error: null }
      ),
    })),
  };
  const selectChain: Record<string, unknown> = {
    eq: vi.fn(() => selectChain),
    order: vi.fn(() => selectChain),
    limit: vi.fn(() => selectChain),
    lt: vi.fn(() => selectChain),
    then: (resolve: (v: unknown) => void) =>
      resolve(impl.select ?? { data: [], error: null }),
  };
  return {
    from: vi.fn(() => ({
      insert: vi.fn(() => insertChain),
      select: vi.fn(() => selectChain),
    })),
  } as unknown as Parameters<typeof logAudit>[0];
}

describe('logAudit', () => {
  it('inserts the audit row and returns its id', async () => {
    const db = fakeDb({
      insert: { data: { id: 'audit-1' }, error: null },
    });
    const result = await logAudit(db, {
      accountId: 'acct-1',
      actorId: 'user-1',
      action: 'refund.decided',
      entityType: 'refund',
      entityId: 'refund-1',
      details: { status: 'approved' },
    });
    expect(result).toEqual({ ok: true, id: 'audit-1' });
    expect(db.from).toHaveBeenCalledWith('audit_log');
  });

  it('never throws: a failed insert reports ok:false', async () => {
    const db = fakeDb({
      insert: { data: null, error: new Error('table missing') },
    });
    const result = await logAudit(db, {
      accountId: 'acct-1',
      actorId: 'user-1',
      action: 'approval.decided',
    });
    expect(result).toEqual({ ok: false, id: null });
  });

  it('accepts a null actor for system/cron actions', async () => {
    const db = fakeDb({
      insert: { data: { id: 'audit-2' }, error: null },
    });
    const result = await logAudit(db, {
      accountId: 'acct-1',
      actorId: null,
      action: 'auto-close.run',
      details: { closed: 3 },
    });
    expect(result.ok).toBe(true);
  });
});

describe('listAuditLog', () => {
  it('returns newest-first entries', async () => {
    const rows = [
      {
        id: 'a2',
        account_id: 'acct-1',
        actor_id: 'user-1',
        action: 'refund.decided',
        entity_type: 'refund',
        entity_id: 'r1',
        details: { status: 'approved' },
        created_at: '2026-12-08T12:00:00Z',
      },
    ];
    const db = fakeDb({ select: { data: rows, error: null } });
    const entries = await listAuditLog(db, 'acct-1');
    expect(entries).toEqual(rows);
  });

  it('throws on a query error', async () => {
    const db = fakeDb({
      select: { data: null, error: new Error('db down') },
    });
    await expect(listAuditLog(db, 'acct-1')).rejects.toThrow('db down');
  });
});
