import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  error: null as { code?: string; message?: string } | null,
  decryptThrowsFor: new Set<string>(),
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (value: string) => {
    if (h.decryptThrowsFor.has(value)) throw new Error('decrypt failed');
    if (!value.startsWith('enc:')) throw new Error('bad format');
    return value.slice(4);
  },
  encrypt: (value: string) => `enc:${value}`,
}));

import {
  ELEVENLABS_DEFAULT_BASE_URL,
  ELEVENLABS_ENV_API_KEY,
  ELEVENLABS_ENV_BASE_URL,
  loadElevenLabsConfig,
} from './config';

function makeDb() {
  return {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: h.row, error: h.error }),
        }),
      }),
    }),
  };
}

const ENV_KEY = ELEVENLABS_ENV_API_KEY;
const ENV_BASE = ELEVENLABS_ENV_BASE_URL;

describe('loadElevenLabsConfig', () => {
  const savedKey = process.env[ENV_KEY];
  const savedBase = process.env[ENV_BASE];

  beforeEach(() => {
    h.row = null;
    h.error = null;
    h.decryptThrowsFor.clear();
    delete process.env[ENV_KEY];
    delete process.env[ENV_BASE];
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('uses the env key when present, with the env base URL', async () => {
    process.env[ENV_KEY] = 'ELEVENLABSOFFICIAL_API_KEY_PLACEHOLDER';
    process.env[ENV_BASE] = 'https://elevenlabsofficial.com';
    const cfg = await loadElevenLabsConfig(makeDb() as never, 'acc-1');
    expect(cfg).toEqual({
      apiKey: 'ELEVENLABSOFFICIAL_API_KEY_PLACEHOLDER',
      baseUrl: 'https://elevenlabsofficial.com',
    });
  });

  it('uses the default base URL when only the env key is set', async () => {
    process.env[ENV_KEY] = 'ELEVENLABSOFFICIAL_API_KEY_PLACEHOLDER';
    const cfg = await loadElevenLabsConfig(makeDb() as never, 'acc-1');
    expect(cfg?.baseUrl).toBe(ELEVENLABS_DEFAULT_BASE_URL);
    expect(cfg?.baseUrl).toBe('https://elevenlabsofficial.com');
  });

  it('env key wins over the stored settings row', async () => {
    process.env[ENV_KEY] = 'ELEVENLABSOFFICIAL_API_KEY_PLACEHOLDER';
    h.row = {
      api_key_encrypted: 'enc:stored-key',
      base_url: 'https://example.invalid',
      updated_at: '2026-12-09T00:00:00Z',
    };
    const cfg = await loadElevenLabsConfig(makeDb() as never, 'acc-1');
    expect(cfg?.apiKey).toBe('ELEVENLABSOFFICIAL_API_KEY_PLACEHOLDER');
    expect(cfg?.baseUrl).toBe(ELEVENLABS_DEFAULT_BASE_URL);
  });

  it('decrypts the stored settings row when no env key is set', async () => {
    h.row = {
      api_key_encrypted: 'enc:stored-key-value',
      base_url: null,
      updated_at: '2026-12-09T00:00:00Z',
    };
    const cfg = await loadElevenLabsConfig(makeDb() as never, 'acc-1');
    expect(cfg).toEqual({
      apiKey: 'stored-key-value',
      baseUrl: ELEVENLABS_DEFAULT_BASE_URL,
    });
  });

  it('uses the stored base URL when the row sets one', async () => {
    h.row = {
      api_key_encrypted: 'enc:stored-key-value',
      base_url: 'https://elevenlabsofficial.com/',
      updated_at: '2026-12-09T00:00:00Z',
    };
    const cfg = await loadElevenLabsConfig(makeDb() as never, 'acc-1');
    expect(cfg?.baseUrl).toBe('https://elevenlabsofficial.com/');
  });

  it('returns null when nothing is configured anywhere', async () => {
    const cfg = await loadElevenLabsConfig(makeDb() as never, 'acc-1');
    expect(cfg).toBeNull();
  });

  it('returns null when the row has no key', async () => {
    h.row = {
      api_key_encrypted: null,
      base_url: null,
      updated_at: '2026-12-09T00:00:00Z',
    };
    const cfg = await loadElevenLabsConfig(makeDb() as never, 'acc-1');
    expect(cfg).toBeNull();
  });

  it('returns null (not a throw) when the settings table is missing', async () => {
    h.error = {
      code: '42P01',
      message: 'relation "elevenlabs_settings" does not exist',
    };
    const cfg = await loadElevenLabsConfig(makeDb() as never, 'acc-1');
    expect(cfg).toBeNull();
  });

  it('returns null with a safe log when decryption fails — key never in output', async () => {
    h.row = {
      api_key_encrypted: 'corrupt-ciphertext',
      base_url: null,
      updated_at: '2026-12-09T00:00:00Z',
    };
    h.decryptThrowsFor.add('corrupt-ciphertext');
    const cfg = await loadElevenLabsConfig(makeDb() as never, 'acc-1');
    expect(cfg).toBeNull();
    const logged = (
      console.error as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls
      .map((c) => String(c[0]))
      .join('\n');
    expect(logged).toContain('could not be decrypted');
    expect(logged).not.toContain('corrupt-ciphertext');
  });

  it('never returns the key value in any shape when unconfigured', async () => {
    // Guard against a future refactor leaking the ciphertext: the
    // only observable outputs are null or { apiKey, baseUrl }.
    const cfg = await loadElevenLabsConfig(makeDb() as never, 'acc-1');
    expect(JSON.stringify(cfg)).toBe('null');
  });

  // Restore the ambient env so other test files see what they started with.
  afterEach(() => {
    if (savedKey === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = savedKey;
    if (savedBase === undefined) delete process.env[ENV_BASE];
    else process.env[ENV_BASE] = savedBase;
    vi.restoreAllMocks();
  });
});
