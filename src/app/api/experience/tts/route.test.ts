import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  loadAiConfig: vi.fn(),
  loadKeyPool: vi.fn(),
  geminiPoolKeys: vi.fn(),
  loadChatVoiceSettings: vi.fn(),
  decideVoiceReply: vi.fn(),
  saveChatVoiceMode: vi.fn(),
  isOwnerSendBlockedByAi: vi.fn(),
  checkRateLimit: vi.fn(),
  sendMessageToConversation: vi.fn(),
  loadElevenLabsConfig: vi.fn(),
  listElevenLabsVoices: vi.fn(),
  createElevenLabsClient: vi.fn(),
  synthesizeElevenLabsVoiceAsync: vi.fn(),
  waitForElevenLabsTts: vi.fn(),
  convertElevenLabsMp3ToVoiceNote: vi.fn(),
  findRecentProcessingJob: vi.fn(),
  findElevenLabsTtsJob: vi.fn(),
  hashElevenLabsTtsInput: vi.fn(),
  insertElevenLabsTtsJob: vi.fn(),
  updateElevenLabsTtsJob: vi.fn(),
  stringifyCreditsLeft: vi.fn(),
  storageRemove: vi.fn(),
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
  isChatVoiceMode: (value: unknown): boolean =>
    typeof value === 'string' &&
    [
      'male',
      'female',
      'random',
      'text_only',
      'voice_only',
      'automatic',
    ].includes(value),
  saveChatVoiceMode: h.saveChatVoiceMode,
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
  synthesizeElevenLabsVoiceAsync: h.synthesizeElevenLabsVoiceAsync,
  waitForElevenLabsTts: h.waitForElevenLabsTts,
  convertElevenLabsMp3ToVoiceNote: h.convertElevenLabsMp3ToVoiceNote,
}));

vi.mock('../../elevenlabs/helpers', () => ({
  ELEVENLABS_TTS_DEDUP_WINDOW_MS: 300_000,
  findRecentProcessingJob: h.findRecentProcessingJob,
  findElevenLabsTtsJob: h.findElevenLabsTtsJob,
  hashElevenLabsTtsInput: h.hashElevenLabsTtsInput,
  insertElevenLabsTtsJob: h.insertElevenLabsTtsJob,
  stringifyCreditsLeft: h.stringifyCreditsLeft,
  updateElevenLabsTtsJob: h.updateElevenLabsTtsJob,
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
            // Two .eq() calls: the conversations lockout lookup —
            // a row must exist or send:true answers 404.
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({
                  data: {
                    id: '11111111-2222-3333-4444-555555555555',
                    ai_autoreply_disabled: false,
                    ai_autoreply_override: null,
                    assigned_agent_id: null,
                    contact_id: 'contact-1',
                  },
                  error: null,
                }),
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
        remove: h.storageRemove,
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
  h.saveChatVoiceMode.mockResolvedValue(true);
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
  h.synthesizeElevenLabsVoiceAsync.mockResolvedValue({
    ok: true,
    taskId: 'task-1',
  });
  h.waitForElevenLabsTts.mockResolvedValue({
    status: 'completed',
    audioUrl: 'https://cdn.example/audio.mp3',
    creditsLeft: 90,
  });
  h.convertElevenLabsMp3ToVoiceNote.mockResolvedValue({
    ok: true,
    audioUrl: 'https://example.supabase.co/chat-media/el.ogg',
    storagePath: 'acc-1/el.ogg',
  });
  h.findRecentProcessingJob.mockResolvedValue(null);
  h.findElevenLabsTtsJob.mockResolvedValue(null);
  h.hashElevenLabsTtsInput.mockReturnValue('hash-hello-there');
  h.insertElevenLabsTtsJob.mockResolvedValue({ error: null });
  h.updateElevenLabsTtsJob.mockResolvedValue({ error: null });
  h.stringifyCreditsLeft.mockImplementation((value: unknown) =>
    value === null || value === undefined ? null : String(value),
  );
  h.storageRemove.mockResolvedValue({});
  h.sendMessageToConversation.mockResolvedValue({
    messageId: 'msg-1',
    whatsappMessageId: 'wamid-1',
    persisted: true,
  });
  h.synthesizeVoiceWithFallback.mockResolvedValue({
    ok: true,
    audioUrl: 'https://example.supabase.co/chat-media/gemini.ogg',
    storagePath: 'acc-1/gemini.ogg',
  });
});

describe('POST /api/experience/tts — ElevenLabs wiring (async-first)', () => {
  const CONVERSATION_ID = '11111111-2222-3333-4444-555555555555';

  it('female mode + ElevenLabs configured synthesises async with the registry voice_id', async () => {
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
    });
    expect(res.status).toBe(200);
    expect(h.synthesizeElevenLabsVoiceAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Hello there',
        voiceId: 'el-voice-f',
        engine: 'el',
      }),
    );
    // In-request wait is bounded under the 60 s function cap.
    expect(h.waitForElevenLabsTts).toHaveBeenCalledWith(
      expect.anything(),
      'task-1',
      expect.objectContaining({ deadlineMs: 40_000 }),
    );
    expect(h.convertElevenLabsMp3ToVoiceNote).toHaveBeenCalled();
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled();
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({
      provider: 'elevenlabs',
      voice: 'el-voice-f',
      audio_url: 'https://example.supabase.co/chat-media/el.ogg',
      storage_path: 'acc-1/el.ogg',
    });
  });

  it('fast path with send:true delivers in one combined request', async () => {
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
      send: true,
    });
    expect(res.status).toBe(200);
    expect(h.sendMessageToConversation).toHaveBeenCalledTimes(1);
    expect(h.sendMessageToConversation).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        conversationId: CONVERSATION_ID,
        messageType: 'audio',
        mediaUrl: 'https://example.supabase.co/chat-media/el.ogg',
      }),
    );
    expect(res.body).toMatchObject({
      provider: 'elevenlabs',
      message_id: 'msg-1',
      whatsapp_message_id: 'wamid-1',
      persisted: true,
    });
    expect(h.storageRemove).not.toHaveBeenCalled();
  });

  it('combined send with messageId null (persisted false) still returns 200 and never deletes the audio', async () => {
    // Worker C fire-and-forget: Meta delivered, the row persist
    // failed — a success, not a failure, and deleting the audio
    // (or re-posting) would be wrong.
    h.sendMessageToConversation.mockResolvedValue({
      messageId: null,
      whatsappMessageId: 'wamid-9',
      persisted: false,
    });
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
      send: true,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      message_id: null,
      whatsapp_message_id: 'wamid-9',
      persisted: false,
    });
    expect(h.sendMessageToConversation).toHaveBeenCalledTimes(1);
    expect(h.storageRemove).not.toHaveBeenCalled();
  });

  it('slow generation still running at the deadline answers 202 with the taskId (composer polls, nothing sent)', async () => {
    h.waitForElevenLabsTts.mockResolvedValue({ status: 'unknown' });
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
      send: true,
    });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      status: 'processing',
      task_id: 'task-1',
      provider: 'elevenlabs',
    });
    expect(h.insertElevenLabsTtsJob).toHaveBeenCalled();
    expect(h.convertElevenLabsMp3ToVoiceNote).not.toHaveBeenCalled();
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
  });

  it('202 path: a duplicate processing job reuses its taskId (no second POST, no second charge)', async () => {
    h.findRecentProcessingJob.mockResolvedValue({
      task_id: 'task-old',
      status: 'processing',
    });
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
    });
    expect(res.status).toBe(200);
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled();
    expect(h.insertElevenLabsTtsJob).not.toHaveBeenCalled();
    expect(h.waitForElevenLabsTts).toHaveBeenCalledWith(
      expect.anything(),
      'task-old',
      expect.anything(),
    );
    expect(res.body).toMatchObject({ provider: 'elevenlabs' });
  });

  it('duplicate job already completed reuses its stored audio (no re-convert, no double upload)', async () => {
    h.findRecentProcessingJob.mockResolvedValue({
      task_id: 'task-old',
      status: 'processing',
    });
    h.findElevenLabsTtsJob.mockResolvedValue({
      task_id: 'task-old',
      status: 'completed',
      audio_url:
        'https://example.supabase.co/storage/v1/object/public/chat-media/account-acc-1/123-tts-voice.ogg',
    });
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
    });
    expect(res.status).toBe(200);
    expect(h.convertElevenLabsMp3ToVoiceNote).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({
      audio_url:
        'https://example.supabase.co/storage/v1/object/public/chat-media/account-acc-1/123-tts-voice.ogg',
      storage_path: 'account-acc-1/123-tts-voice.ogg',
    });
  });

  it('upstream failed generation is a 503 (never falsely completed, no Gemini retry)', async () => {
    h.waitForElevenLabsTts.mockResolvedValue({
      status: 'failed',
      error: 'ElevenLabs generation failed.',
    });
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
      send: true,
    });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      error: 'ElevenLabs generation failed.',
    });
    expect(h.updateElevenLabsTtsJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        taskId: 'task-1',
        patch: expect.objectContaining({
          status: 'failed',
          error: 'ElevenLabs generation failed.',
        }),
      }),
    );
    expect(h.convertElevenLabsMp3ToVoiceNote).not.toHaveBeenCalled();
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
    expect(h.synthesizeVoiceWithFallback).not.toHaveBeenCalled();
  });

  it('unpersisted job + still processing answers 503, never an unpollable taskId', async () => {
    h.insertElevenLabsTtsJob.mockResolvedValue({
      error: new Error('relation "elevenlabs_tts_jobs" does not exist'),
    });
    h.waitForElevenLabsTts.mockResolvedValue({ status: 'unknown' });
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
    });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      error: expect.stringContaining('could not be tracked'),
    });
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
  });

  it('a conversion failure is a 503 and nothing is sent', async () => {
    h.convertElevenLabsMp3ToVoiceNote.mockResolvedValue({
      ok: false,
      code: 'tts_encode_failed',
      message: 'The ElevenLabs audio could not be decoded as a voice note.',
    });
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
      send: true,
    });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'tts_encode_failed' });
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
    expect(h.updateElevenLabsTtsJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        patch: expect.objectContaining({ status: 'failed' }),
      }),
    );
  });

  it('no ElevenLabs key runs the Gemini path untouched', async () => {
    h.loadElevenLabsConfig.mockResolvedValue(null);
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
    });
    expect(res.status).toBe(200);
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled();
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
      conversation_id: CONVERSATION_ID,
    });
    expect(res.status).toBe(200);
    expect(h.synthesizeElevenLabsVoiceAsync).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({ provider: 'gemini' });
  });

  it('an ElevenLabs failure is a 503 (no silent Gemini retry)', async () => {
    h.synthesizeElevenLabsVoiceAsync.mockResolvedValue({
      ok: false,
      code: 'elevenlabs_credits_exhausted',
      message: 'Not enough ElevenLabs credits.',
    });
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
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

describe('POST /api/experience/tts — body voice_mode (male-voice race fix, Option E)', () => {
  const CONVERSATION_ID = '11111111-2222-3333-4444-555555555555';

  // Gemini path throughout (no ElevenLabs key): the response `voice`
  // is the Gemini voice name, so male → Fenrir / female → Aoede is
  // directly observable. `send: true` mirrors the incident — the
  // owner's Send-as-voice, synthesised under the mode the DB still
  // held because the header's async save had not landed yet.
  beforeEach(() => {
    h.loadElevenLabsConfig.mockResolvedValue(null);
  });

  it('male selection with the DB still female sends Fenrir and persists the new mode', async () => {
    h.loadChatVoiceSettings.mockResolvedValue({
      mode: 'female',
      lockedVoice: null,
    });
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
      send: true,
      voice_mode: 'male',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      provider: 'gemini',
      voice: 'Fenrir',
      message_id: 'msg-1',
    });
    expect(h.synthesizeVoiceWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({ voiceOverride: 'Fenrir' }),
    );
    expect(h.saveChatVoiceMode).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      CONVERSATION_ID,
      'male',
    );
    expect(h.sendMessageToConversation).toHaveBeenCalledTimes(1);
  });

  it('female selection with the DB still male sends Aoede and persists the new mode', async () => {
    h.loadChatVoiceSettings.mockResolvedValue({
      mode: 'male',
      lockedVoice: null,
    });
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
      send: true,
      voice_mode: 'female',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ provider: 'gemini', voice: 'Aoede' });
    expect(h.synthesizeVoiceWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({ voiceOverride: 'Aoede' }),
    );
    expect(h.saveChatVoiceMode).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      CONVERSATION_ID,
      'female',
    );
  });

  it('a body mode that already matches the DB skips the persist (no extra round trip)', async () => {
    h.loadChatVoiceSettings.mockResolvedValue({
      mode: 'male',
      lockedVoice: null,
    });
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
      send: true,
      voice_mode: 'male',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ voice: 'Fenrir' });
    expect(h.saveChatVoiceMode).not.toHaveBeenCalled();
  });

  it('an invalid voice_mode is ignored — the stored mode decides, nothing is persisted', async () => {
    h.loadChatVoiceSettings.mockResolvedValue({
      mode: 'female',
      lockedVoice: null,
    });
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
      send: true,
      voice_mode: 'bogus',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ voice: 'Aoede' });
    expect(h.saveChatVoiceMode).not.toHaveBeenCalled();
  });

  it('a failed persist never fails the send — the new mode still decides the voice (fail-open)', async () => {
    h.loadChatVoiceSettings.mockResolvedValue({
      mode: 'female',
      lockedVoice: null,
    });
    h.saveChatVoiceMode.mockResolvedValue(false);
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
      send: true,
      voice_mode: 'male',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ voice: 'Fenrir' });
    expect(h.sendMessageToConversation).toHaveBeenCalledTimes(1);
  });

  it('stale opposite-gender lock + new mode: the lock follows the new mode (persist succeeds)', async () => {
    h.loadChatVoiceSettings.mockResolvedValue({
      mode: 'female',
      lockedVoice: 'Aoede',
    });
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
      send: true,
      voice_mode: 'male',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ voice: 'Fenrir' });
    expect(h.synthesizeVoiceWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({ voiceOverride: 'Fenrir' }),
    );
    expect(h.saveChatVoiceMode).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      CONVERSATION_ID,
      'male',
    );
  });

  it('stale opposite-gender lock + new mode: the lock is still dropped when the persist fails', async () => {
    h.loadChatVoiceSettings.mockResolvedValue({
      mode: 'female',
      lockedVoice: 'Aoede',
    });
    h.saveChatVoiceMode.mockResolvedValue(false);
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
      send: true,
      voice_mode: 'male',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ voice: 'Fenrir' });
    expect(h.sendMessageToConversation).toHaveBeenCalledTimes(1);
  });

  it('no voice_mode in the body → no persist, the stored mode decides (existing behaviour)', async () => {
    h.loadChatVoiceSettings.mockResolvedValue({
      mode: 'female',
      lockedVoice: null,
    });
    const res = await post({
      text: 'Hello there',
      conversation_id: CONVERSATION_ID,
      send: true,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ voice: 'Aoede' });
    expect(h.saveChatVoiceMode).not.toHaveBeenCalled();
  });
});
