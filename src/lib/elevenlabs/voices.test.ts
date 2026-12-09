import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  deleteElevenLabsVoice,
  isElevenLabsEngine,
  listElevenLabsVoices,
  resolveRegistryVoiceId,
  setElevenLabsVoice,
  validateVoiceId,
  type ElevenLabsVoiceRow,
} from './voices';

/**
 * Chainable Supabase stub: every method call records [method, args]
 * and returns another chainable stub; awaiting any chain resolves to
 * the configured `result`. This mirrors how the real PostgREST
 * builder is awaited at the end of a chain.
 */
function chainable(result: unknown, calls: unknown[][]): unknown {
  const handler: ProxyHandler<Record<string, unknown>> = {
    get(_target, prop) {
      if (prop === 'then') {
        return (resolve: (v: unknown) => void) =>
          Promise.resolve(result).then(resolve);
      }
      if (prop === 'catch') {
        return (reject: (e: unknown) => void) =>
          Promise.resolve(result).catch(reject);
      }
      return (...args: unknown[]) => {
        calls.push([String(prop), ...args]);
        return chainable(result, calls);
      };
    },
  };
  return new Proxy({}, handler);
}

function makeDb(result: unknown) {
  const calls: unknown[][] = [];
  return {
    calls,
    db: {
      from: () => chainable(result, calls),
    },
  };
}

function row(overrides: Partial<ElevenLabsVoiceRow> = {}): ElevenLabsVoiceRow {
  return {
    id: 'row-1',
    account_id: 'acc-1',
    gender: 'female',
    voice_id: 'voice-abc',
    engine: 'el',
    label: null,
    is_default: false,
    created_at: '2026-12-09T00:00:00Z',
    updated_at: '2026-12-09T00:00:00Z',
    ...overrides,
  };
}

describe('validateVoiceId', () => {
  it('accepts a normal id unchanged', () => {
    expect(validateVoiceId('voice-abc')).toEqual({
      ok: true,
      voiceId: 'voice-abc',
    });
  });

  it('returns weird ids byte-for-byte (prefix / punctuation / case kept)', () => {
    const weird = 'EL_v2:Voice.ABC-123/extra?x=1&y=2';
    expect(validateVoiceId(weird)).toEqual({ ok: true, voiceId: weird });
  });

  it('rejects empty, whitespace-only, and non-string values', () => {
    expect(validateVoiceId('')).toEqual({
      ok: false,
      error: 'voice_id must be a non-empty string',
    });
    expect(validateVoiceId('   ')).toEqual({
      ok: false,
      error: 'voice_id must be a non-empty string',
    });
    expect(validateVoiceId(null).ok).toBe(false);
    expect(validateVoiceId(42).ok).toBe(false);
  });
});

describe('isElevenLabsEngine', () => {
  it('accepts exactly el / elpro / hailuo / cartesia', () => {
    for (const e of ['el', 'elpro', 'hailuo', 'cartesia']) {
      expect(isElevenLabsEngine(e)).toBe(true);
    }
    expect(isElevenLabsEngine('elevenlabs')).toBe(false);
    expect(isElevenLabsEngine('EL')).toBe(false);
    expect(isElevenLabsEngine('')).toBe(false);
    expect(isElevenLabsEngine(null)).toBe(false);
  });
});

describe('listElevenLabsVoices', () => {
  it('returns rows in gender / default / created order', async () => {
    const rows = [
      row({ gender: 'female' }),
      row({ id: 'row-2', gender: 'male' }),
    ];
    const { db, calls } = makeDb({ data: rows, error: null });
    const out = await listElevenLabsVoices(db as never, 'acc-1');
    expect(out).toEqual(rows);
    const methods = calls.map((c) => c[0]);
    expect(methods).toContain('select');
    expect(methods).toContain('eq');
    expect(calls.filter((c) => c[0] === 'order').map((c) => c[1])).toEqual([
      'gender',
      'is_default',
      'created_at',
    ]);
    expect(
      calls.find((c) => c[0] === 'order' && c[1] === 'is_default')?.[2]
    ).toEqual({ ascending: false });
  });

  it('returns [] when the table is missing (migration not applied)', async () => {
    const { db } = makeDb({
      data: null,
      error: {
        code: '42P01',
        message: 'relation "elevenlabs_voices" does not exist',
      },
    });
    await expect(listElevenLabsVoices(db as never, 'acc-1')).resolves.toEqual(
      []
    );
  });
});

describe('setElevenLabsVoice', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('upserts byte-for-byte: a weird voice_id is stored unchanged', async () => {
    const weird = 'EL_v2:Voice.ABC-123/extra?x=1&y=2';
    const saved = row({ voice_id: weird, engine: 'elpro', label: 'Test' });
    const { db, calls } = makeDb({ data: saved, error: null });
    const out = await setElevenLabsVoice(db as never, 'acc-1', {
      gender: 'female',
      voiceId: weird,
      engine: 'elpro',
      label: 'Test',
    });
    expect(out.voice_id).toBe(weird);
    const upsert = calls.find((c) => c[0] === 'upsert');
    expect(upsert).toBeDefined();
    const payload = upsert?.[1] as Record<string, unknown>;
    expect(payload.voice_id).toBe(weird);
    expect(payload.account_id).toBe('acc-1');
    expect(payload.gender).toBe('female');
    expect(payload.engine).toBe('elpro');
    expect(upsert?.[2]).toEqual({ onConflict: 'account_id,gender,voice_id' });
  });

  it('clears is_default on the other rows of that gender when makeDefault', async () => {
    const saved = row({ is_default: true });
    const { db, calls } = makeDb({ data: saved, error: null });
    await setElevenLabsVoice(db as never, 'acc-1', {
      gender: 'female',
      voiceId: 'voice-new',
      engine: 'el',
      makeDefault: true,
    });
    const update = calls.find((c) => c[0] === 'update');
    expect(update).toBeDefined();
    expect((update?.[1] as Record<string, unknown>).is_default).toBe(false);
    expect(
      calls.filter((c) => c[0] === 'eq').map((c) => c.slice(1))
    ).toContainEqual(['gender', 'female']);
    expect(
      calls.filter((c) => c[0] === 'neq').map((c) => c.slice(1))
    ).toContainEqual(['voice_id', 'voice-new']);
    const upsert = calls.find((c) => c[0] === 'upsert');
    expect((upsert?.[1] as Record<string, unknown>).is_default).toBe(true);
  });

  it('does not touch other defaults when makeDefault is false', async () => {
    const { db, calls } = makeDb({ data: row(), error: null });
    await setElevenLabsVoice(db as never, 'acc-1', {
      gender: 'male',
      voiceId: 'voice-m',
      engine: 'hailuo',
    });
    expect(calls.find((c) => c[0] === 'update')).toBeUndefined();
  });

  it('rejects an invalid engine', async () => {
    const { db } = makeDb({ data: row(), error: null });
    await expect(
      setElevenLabsVoice(db as never, 'acc-1', {
        gender: 'female',
        voiceId: 'voice-abc',
        engine: 'elevenlabs',
      })
    ).rejects.toThrow('engine must be one of el, elpro, hailuo, cartesia');
  });

  it('rejects an empty voice_id', async () => {
    const { db } = makeDb({ data: row(), error: null });
    await expect(
      setElevenLabsVoice(db as never, 'acc-1', {
        gender: 'female',
        voiceId: '   ',
        engine: 'el',
      })
    ).rejects.toThrow('voice_id must be a non-empty string');
  });

  it('rejects an invalid gender', async () => {
    const { db } = makeDb({ data: row(), error: null });
    await expect(
      setElevenLabsVoice(db as never, 'acc-1', {
        gender: 'other' as 'male',
        voiceId: 'voice-abc',
        engine: 'el',
      })
    ).rejects.toThrow("gender must be 'male' or 'female'");
  });
});

describe('deleteElevenLabsVoice', () => {
  it('deletes owner-scoped: account_id AND id must both match', async () => {
    const { db, calls } = makeDb({ error: null });
    await deleteElevenLabsVoice(db as never, 'acc-1', 'row-1');
    expect(calls.find((c) => c[0] === 'delete')).toBeDefined();
    const eqs = calls.filter((c) => c[0] === 'eq').map((c) => c.slice(1));
    expect(eqs).toContainEqual(['account_id', 'acc-1']);
    expect(eqs).toContainEqual(['id', 'row-1']);
  });

  it('throws when the delete itself errors', async () => {
    const { db } = makeDb({ error: { message: 'boom' } });
    await expect(
      deleteElevenLabsVoice(db as never, 'acc-1', 'row-1')
    ).rejects.toBeTruthy();
  });
});

describe('resolveRegistryVoiceId', () => {
  it('prefers the default voice of the gender', () => {
    const voices = [
      row({ id: 'a', voice_id: 'first', is_default: false }),
      row({ id: 'b', voice_id: 'chosen', is_default: true }),
    ];
    expect(resolveRegistryVoiceId(voices, 'female')).toBe('chosen');
  });

  it('falls back to the first row when no default is set', () => {
    const voices = [
      row({ id: 'a', voice_id: 'first', is_default: false }),
      row({ id: 'b', voice_id: 'second', is_default: false }),
    ];
    expect(resolveRegistryVoiceId(voices, 'female')).toBe('first');
  });

  it('returns the voice_id exactly as stored', () => {
    const weird = 'EL_v2:Voice.ABC-123/extra?x=1';
    const voices = [row({ voice_id: weird, is_default: true })];
    expect(resolveRegistryVoiceId(voices, 'female')).toBe(weird);
  });

  it('returns null for a gender with no rows (empty registry)', () => {
    expect(resolveRegistryVoiceId([], 'male')).toBeNull();
    expect(
      resolveRegistryVoiceId([row({ gender: 'female' })], 'male')
    ).toBeNull();
  });
});
