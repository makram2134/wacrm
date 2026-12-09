import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Migration 085 content check — no live DB needed. Guards the two
 * things that are easy to get wrong by hand: the three new tables
 * and the redeem_invitation guard counts. The guard baseline is
 * 084's 95 tables / 94 UNION ALL; 085 adds exactly three tables,
 * so the guard must hold 98 tables / 97 UNION ALL. Counts are taken
 * inside the guard function body only (the header comments mention
 * the numbers too, so a whole-file count would be wrong).
 */
const MIGRATION_PATH = join(
  process.cwd(),
  'supabase',
  'migrations',
  '085_elevenlabs_tts.sql'
);

function guardBody(sql: string): string {
  const start = sql.indexOf(
    'CREATE OR REPLACE FUNCTION public.redeem_invitation('
  );
  expect(start).toBeGreaterThan(-1);
  return sql.slice(start);
}

describe('migration 085_elevenlabs_tts.sql', () => {
  const sql = readFileSync(MIGRATION_PATH, 'utf8');
  const guard = guardBody(sql);

  it('creates the three ElevenLabs tables', () => {
    for (const table of [
      'elevenlabs_settings',
      'elevenlabs_voices',
      'elevenlabs_tts_jobs',
    ]) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${table} (`);
      expect(sql).toContain(`ENABLE ROW LEVEL SECURITY`);
      expect(sql).toContain(`${table}_select`);
    }
  });

  it('defines the registry columns and constraints', () => {
    expect(sql).toContain(
      `gender TEXT NOT NULL CHECK (gender IN ('male', 'female'))`
    );
    expect(sql).toContain('UNIQUE (account_id, gender, voice_id)');
    expect(sql).toContain('task_id TEXT NOT NULL UNIQUE');
    expect(sql).toContain(
      'CREATE INDEX IF NOT EXISTS elevenlabs_tts_jobs_account_created_idx'
    );
    expect(sql).toContain(
      'ON public.elevenlabs_tts_jobs (account_id, created_at)'
    );
  });

  it('jobs table has input_hash (dedup identity) and error (specific failure) columns', () => {
    const jobs = sql.slice(
      sql.indexOf('CREATE TABLE IF NOT EXISTS public.elevenlabs_tts_jobs ('),
      sql.indexOf('CREATE INDEX IF NOT EXISTS elevenlabs_tts_jobs_account_created_idx')
    );
    expect(jobs).toContain('input_hash TEXT');
    expect(jobs).toContain('error TEXT');
  });

  it('redefines the redeem_invitation guard in full', () => {
    expect(guard).toContain(
      'CREATE OR REPLACE FUNCTION public.redeem_invitation('
    );
    expect(guard).toContain(
      'GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated'
    );
  });

  it('guard: 084 baseline 95 tables / 94 UNION ALL + 3 new tables = 98 / 97', () => {
    // 98 SELECT 1 FROM <table> lines inside the EXISTS, plus the
    // one profiles check above it = 99 in the whole guard body.
    const selects = guard.match(/SELECT 1 FROM/g) ?? [];
    expect(selects.length).toBe(99);
    const unions = guard.match(/UNION ALL/g) ?? [];
    expect(unions.length).toBe(97);
  });

  it('guard: the three new tables are in the UNION list', () => {
    for (const table of [
      'elevenlabs_settings',
      'elevenlabs_voices',
      'elevenlabs_tts_jobs',
    ]) {
      expect(guard).toContain(
        `UNION ALL SELECT 1 FROM ${table} WHERE account_id = v_old_account_id`
      );
    }
  });

  it('guard: every 084 table is still present (no line dropped)', () => {
    const before = readFileSync(
      join(process.cwd(), 'supabase', 'migrations', '084_ai_memory_24h.sql'),
      'utf8'
    );
    const beforeGuard = before.slice(
      before.indexOf('CREATE OR REPLACE FUNCTION public.redeem_invitation(')
    );
    for (const line of beforeGuard.split('\n')) {
      const trimmed = line.trim();
      if (
        trimmed.startsWith('SELECT 1 FROM') ||
        trimmed.startsWith('UNION ALL SELECT 1 FROM')
      ) {
        expect(guard).toContain(trimmed);
      }
    }
  });

  it('is idempotent in shape (IF NOT EXISTS / DROP POLICY IF EXISTS)', () => {
    expect(sql).not.toMatch(/CREATE TABLE public\.elevenlabs/);
    expect(sql).toContain('DROP POLICY IF EXISTS elevenlabs_settings_select');
    expect(sql).toContain('DROP POLICY IF EXISTS elevenlabs_voices_select');
    expect(sql).toContain('DROP POLICY IF EXISTS elevenlabs_tts_jobs_select');
  });
});
