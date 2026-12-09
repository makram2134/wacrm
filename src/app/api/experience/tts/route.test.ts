import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  loadAiConfig: vi.fn(),
  loadKeyPool: vi.fn(),
  geminiPoolKeys: vi.fn(),
  loadChatVoiceSettings: vi.fn(),
  decideVoiceReply: vi.fn(),
  isOwnerSendBlockedByAi: vi.fn(),
  checkRateLimit: vi.fn(),
  sendMessageToConversation: vi.fn(),
  loadElevenLabsConfig: vi.fn(),
  listElevenLabsVoices: vi.fn(),
  createElevenLabsClient: vi.fn(),
  synthesizeElevenLabsVoice: vi.fn(),
  synthesizeVoiceWithFallback: vi.fn(),
  settingsRow: null as Record<string, unknown> | null,
  registryVoices: [] as Record<string, unknown>[],
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: (err as { status?: number } | null)?.status ?? 500,
  }),
}));

vi.mock('@/lib/ai/config', () => ({
  loadAiConfig: h.loadAiConfig,
}));

vi.mock('@/lib/ai/key-pool', () => ({
  loadKeyPool: h.loadKeyPool,
  geminiPoolKeys: h.geminiPoolKeys,
}));

vi.mock('@/lib/ai/voice-mode', () => ({
  loadChatVoiceSettings: h.loadChatVoiceSettings,
  decideVoiceReply: h.decideVoiceReply,
  resolveElevenLabsGenderForMode: (args: {
    voiceName?: string | null;
    mode?: string | null;
    defaultVoice?: string | null;
  }) => {
    const female = ['Aoede', 'Kore', 'Sulafat'];
    const male = ['Fenrir', 'Charon'];
    if (args.voiceName && female.includes(args.voiceName)) return 'female';
    if (args.voiceName && male.includes(args.voiceName)) return 'male';
    if (args.mode === 'female') return 'female';
    if (args.mode === 'male') return 'male';
    if (args.defaultVoice && female.includes(args.defaultVoice)) {
      return 'female';
    }
    return 'male';
  },
}));

vi.mock('@/lib/ai/owner-send-guard', () => ({
  isOwnerSendBlockedByAi: h.isOwnerSendBlockedByAi,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: h.checkRateLimit,
  rateLimitResponse: () => ({
    body: { error: 'rate limited' },
    status: 429,
  }),
  RATE_LIMITS: { send: { limit: 60, windowMs: 60_000 } },
}));

vi.mock('@/lib/whatsapp/send-message', () => ({
  sendMessageToConversation: h.sendMessageToConversation,
  SendMessageError: class SendMessageError extends Error {
    status: number;
    constructor(message: string, status = 500) {
      super(message);
      this.status = status;
    }
  },
}));

vi.mock('@/lib/elevenlabs/config', () => ({
  loadElevenLabsConfig: h.loadElevenLabsConfig,
}));

vi.mock('@/lib/elevenlabs/client', () => ({
  createElevenLabsClient: h.createElevenLabsClient,
}));

vi.mock('@/lib/elevenlabs/tts', () => ({
  synthesizeElevenLabsVoice: h.synthesizeElevenLabsVoice,
}));

vi.mock('@/lib/elevenlabs/voices', () => ({
  listElevenLabsVoices: h.listElevenLabsVoices,
  resolveRegistryVoiceId: (
    voices: { gender: string; voice_id: string; is_default: boolean }[],
    gender: string
  ) => {
    const forGender = voices.filter((v) => v.gender === gender);
    if (forGender.length === 0) return null;
    return (forGender.find((v) => v.is_default) ?? forGender[0]).voice_id;
  },
  isElevenLabsEngine: (value: unknown) =>
    typeof value === 'string' &&
    ['el', 'elpro', 'hailuo', 'cartesia'].includes(value),
}));

vi.mock('@/lib/experience/tts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/experience/tts')>();
  return {
    ...actual,
    synthesizeVoiceWithFallback: h.synthesizeVoiceWithFallback,
  };
});

import { GET, POST } from './route';

function supabaseMock() {
  return {
    from: (table: string) => {
      if (table === 'voice_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({ data: h.settingsRow, error: null }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: () => Promise.resolve({ data: null, error: null }),
            }),
            maybeSingle: () => Promise.resolve({ data: null, error: null }),
          }),
        }),
      };
    },
    storage: {
      from: () => ({
        upload: async () => ({ error: null }),
        getPublicUrl: (path: string) => ({
          data: {
            publicUrl: `https://example.supabase.co/storage/v1/object/public/chat-media/${path}`,
          },
        }),
        remove: async () => ({}),
      }),
    },
  };
}

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/experience/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  h.requireRole.mockResolvedValue({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'agent',
    supabase: supabaseMock(),
  });
  h.settingsRow = {
    tts_enabled: true,
    tts_provider: 'gemini',
    voice_clone_status: 'none',
    clone_sample_url: null,
    voice: 'Fenrir',
  };
  h.loadAiConfig.mockResolvedValue({
    apiKey: 'gemini-key',
    baseUrl: null,
  });
  h.loadKeyPool.mockResolvedValue([]);
  h.geminiPoolKeys.mockReturnValue([]);
  h.loadChatVoiceSettings.mockResolvedValue({
    mode: 'female',
    lockedVoice: null,
  });
  h.decideVoiceReply.mockImplementation((args: { mode: string }) => ({
    sendVoice: true,
    voiceName: args.mode === 'female' ? 'Aoede' : 'Fenrir',
  }));
  h.isOwnerSendBlockedByAi.mockResolvedValue(false);
  h.checkRateLimit.mockReturnValue({ success: true });
  h.registryVoices = [
    {
      id: 'row-f',
      account_id: 'acc-1',
      gender: 'female',
      voice_id: 'el-voice-f',
      engine: 'el',
      label: null,
      is_default: true,
      created_at: '2026-12-09T00:00:00.000Z',
      updated_at: '2026-12-09T00:00:00.000Z',
    },
    {
      id: 'row-m',
      account_id: 'acc-1',
      gender: 'male',
      voice_id: 'el-voice-m',
      engine: 'el',
      label: null,
      is_default: true,
      created_at: '2026-12-09T00:00:00.000Z',
      updated_at: '2026-12-09T00:00:00.000Z',
    },
  ];
  h.loadElevenLabsConfig.mockResolvedValue({
    apiKey: 'el-test-key',
    baseUrl: 'https://elevenlabsofficial.com',
  });
  h.listElevenLabsVoices.mockImplementation(async () => h.registryVoices);
  h.createElevenLabsClient.mockReturnValue({});
  h.synthesizeElevenLabsVoice.mockResolvedValue({
    ok: true,
    audioUrl: 'https://example.supabase.co/chat-media/el.ogg',
    storagePath: 'acc-1/el.ogg',
  });
  h.synthesizeVoiceWithFallback.mockResolvedValue({
    ok: true,
    audioUrl: 'https://example.supabase.co/chat-media/gemini.ogg',
    storagePath: 'acc-1/gemini.ogg',
  });
});

describe('POST /api/experience/tts — ElevenLabs wiring', () => {
  it('female mode + ElevenLabs configured synthesises with the registry voice_id', async () => {
    const res = await post({
      text: 'Hello there',
      conversation_id: '11111111-2222-3333-4444-555555555555',
    });
    expect(res.status).toBe(200);
    expect(h.synthesizeElevenLabsVoice).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Hello there',
        voiceId: 'el-voice-f',
        engine: 'el',
      })
    );
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({
      provider: 'elevenlabs',
      voice: 'el-voice-f',
      audio_url: 'https://example.supabase.co/chat-media/el.ogg',
      storage_path: 'acc-1/el.ogg',
    });
  });

  it('no ElevenLabs key runs the Gemini path untouched', async () => {
    h.loadElevenLabsConfig.mockResolvedValue(null);
    const res = await post({
      text: 'Hello there',
      conversation_id: '11111111-2222-3333-4444-555555555555',
    });
    expect(res.status).toBe(200);
    expect(h.synthesizeElevenLabsVoice).not.toHaveBeenCalled();
    expect(h.synthesizeVoiceWithFallback).toHaveBeenCalled();
    expect(res.body).toMatchObject({
      provider: 'gemini',
      voice: 'Aoede',
      audio_url: 'https://example.supabase.co/chat-media/gemini.ogg',
    });
  });

  it('empty registry runs the Gemini path untouched', async () => {
    h.registryVoices = [];
    const res = await post({
      text: 'Hello there',
      conversation_id: '11111111-2222-3333-4444-555555555555',
    });
    expect(res.status).toBe(200);
    expect(h.synthesizeElevenLabsVoice).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({ provider: 'gemini' });
  });

  it('an ElevenLabs failure is a 503 (no silent Gemini retry)', async () => {
    h.synthesizeElevenLabsVoice.mockResolvedValue({
      ok: false,
      code: 'elevenlabs_credits_exhausted',
      message: 'Not enough ElevenLabs credits.',
    });
    const res = await post({
      text: 'Hello there',
      conversation_id: '11111111-2222-3333-4444-555555555555',
    });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      code: 'elevenlabs_credits_exhausted',
    });
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled();
  });
});

describe('GET /api/experience/tts — ElevenLabs status block', () => {
  it('extends the status additively with the elevenlabs block', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      configured: true,
      provider: 'gemini',
      elevenlabs: {
        configured: true,
        maleVoiceSet: true,
        femaleVoiceSet: true,
        provider: 'elevenlabs',
      },
    });
  });

  it('reports elevenlabs unconfigured when no key exists', async () => {
    h.loadElevenLabsConfig.mockResolvedValue(null);
    const res = await GET();
    expect(res.body).toMatchObject({
      elevenlabs: {
        configured: false,
        maleVoiceSet: false,
        femaleVoiceSet: false,
        provider: 'gemini',
      },
    });
  });
});
