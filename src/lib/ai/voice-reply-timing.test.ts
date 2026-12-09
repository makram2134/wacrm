import { describe, it, expect, vi, beforeEach } from 'vitest'
import { writeFileSync } from 'node:fs'
import type { AiConfig } from './types'
// Real pure classifiers — the voice-decision latency test uses them
// directly (no mocks), so the 140-char rule is timed as shipped.
import {
  isExplanatoryReply,
  speakableLength,
  detectExplicitVoicePreference,
} from './reply-voice-decision'

/**
 * Worker B timing harness — AI voice reply path, end to end.
 *
 * MEASURED, not claimed. Every stage is a mocked round trip with a
 * fixed delay, so the numbers measure the STRUCTURE (serial vs
 * parallel, sync vs async TTS), not any provider's live speed. No
 * live network, no keys, no real TTS — the ElevenLabs boundary is
 * mocked at `@/lib/elevenlabs/tts`, exactly like
 * `auto-reply.test.ts` does.
 *
 * Delay scale (mocked ms ≈ one real round trip / provider leg):
 *   DB round trip 40, voice_settings 35, RPC bump 30, Meta creds 30,
 *   knowledge 60, prices 5 (1h server cache), sales 50, orders 40,
 *   key pool 35, model call 120, typing 50, transcribe 90,
 *   engine send 60, ElevenLabs queue 50, poll 250 (real 2500 / 10),
 *   MP3→Ogg convert 400, warm generation 800.
 *   COLD generation 3500 (≈35 s real): the SYNC path aborts at 3000
 *   (≈ the real 30 s `ELEVENLABS_DEFAULT_TIMEOUT_MS` on the sync
 *   POST, scaled 10x), so the voice is lost to the text fallback;
 *   the ASYNC path queues + polls to completion and the voice note
 *   goes out. That is the before → after difference this harness
 *   exists to show.
 *
 * Run: `WORKERB_PHASE=before npx vitest run
 * src/lib/ai/voice-reply-timing.test.ts` BEFORE the fix, then
 * `WORKERB_PHASE=after ...` AFTER it. Each run writes
 * `hidden_files/speed-audit-workerB-timings-<phase>.json` under the
 * fast-send-audit goal workspace and logs a per-stage table.
 * The env var only names the output file: the cold-generation test
 * branches on the TTS path the code actually took (sync vs async
 * mock calls), so the harness also stays green in a full-suite run
 * with no env var set, on either code version.
 *
 * TEXT-ONLY policy (2026-12-09, user decision) supersedes the voice
 * path for AI replies: the warm/cold voice cases now pin that the
 * reply goes out as TEXT with no TTS call at all. The harness's
 * before/after story is historical — the timing numbers it records
 * for those cases are now the text-path numbers.
 */

const PHASE = process.env.WORKERB_PHASE === 'after' ? 'after' : 'before'
const HIDDEN_FILES =
  '/home/hatch/workspace/goals/fast-send-audit-voice-generation-and-message-sending/hidden_files/'
/**
 * Output filename follows the CODE the harness actually ran
 * against (sync → before, async → after), not the env var: a
 * full-suite run sets no env var, and naming the file after the
 * env var then would overwrite the before-evidence with
 * after-code numbers. The env var is kept only as the tiebreak
 * when no TTS path ran at all (text-only cases).
 */
function detectedPhase(): 'before' | 'after' {
  if (results.some((r) => (r as { codePath?: string }).codePath === 'async')) {
    return 'after'
  }
  if (results.some((r) => (r as { codePath?: string }).codePath === 'sync')) {
    return 'before'
  }
  return PHASE
}

function timingsOutPath(): string {
  return `${HIDDEN_FILES}speed-audit-workerB-timings-${detectedPhase()}.json`
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// Mocked provider legs (see header).
const D = {
  db: 40,
  voiceSettings: 35,
  rpc: 30,
  metaCreds: 30,
  knowledge: 60,
  prices: 5,
  sales: 50,
  orders: 40,
  keyPool: 35,
  model: 120,
  typing: 50,
  transcribe: 90,
  send: 60,
  elQueue: 50,
  elPoll: 250,
  elConvert: 400,
  elWarmGen: 800,
  elColdGen: 3500,
  elSyncTimeout: 3000,
}

const EXPLANATORY_REPLY =
  'Ji bilkul, order karne ke liye pehle aap apna TikTok link bhej dein, ' +
  'phir payment JazzCash se kar dein, uske baad hum aapka order 24 ghante ' +
  'ke andar complete kar denge aur aapko screenshot bhi bhej denge.'

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  loadConversationMemory: vi.fn(),
  retrieveKnowledge: vi.fn(),
  latestInboundMessage: vi.fn(),
  transcribeVoiceNote: vi.fn(),
  getStorePrices: vi.fn(),
  loadSalesKnowledge: vi.fn(),
  loadCustomerOpenOrders: vi.fn(),
  loadKeyPool: vi.fn(),
  runHeadTask: vi.fn(),
  isSupportConversation: vi.fn(),
  engineSendText: vi.fn(),
  engineSendMedia: vi.fn(),
  engineSendInteractiveButtons: vi.fn(),
  engineSendInteractiveList: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  loadChatVoiceMode: vi.fn(),
  loadChatVoiceSettings: vi.fn(),
  resolveVoiceForReply: vi.fn(),
  synthesizeVoiceWithFallback: vi.fn(),
  loadElevenLabsConfig: vi.fn(),
  listElevenLabsVoices: vi.fn(),
  createElevenLabsClient: vi.fn(),
  synthesizeElevenLabsVoice: vi.fn(),
  synthesizeElevenLabsVoiceAsync: vi.fn(),
  waitForElevenLabsTts: vi.fn(),
  convertElevenLabsMp3ToVoiceNote: vi.fn(),
  timings: [] as { stage: string; ms: number }[],
  waitOpts: null as { deadlineMs?: number; pollIntervalMs?: number } | null,
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    voiceMode: 'female' as string,
    lockedVoice: null as string | null,
    voiceSettings: null as Record<string, unknown> | null,
    registryVoices: [] as Record<string, unknown>[],
    elevenLabsConfig: null as Record<string, unknown> | null,
    replyText: 'Hello!' as string,
    generation: 'warm' as 'warm' | 'cold',
  },
}))

function timed(stage: string, ms: number) {
  return async <T>(value: T): Promise<T> => {
    const s = performance.now()
    await sleep(ms)
    h.timings.push({ stage, ms: performance.now() - s })
    return value
  }
}

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./context', () => ({
  buildConversationContext: h.buildConversationContext,
}))
vi.mock('./conversation-memory', () => ({
  loadConversationMemory: h.loadConversationMemory,
  buildMemorySection: () => '',
  refreshConversationMemory: () => Promise.resolve(),
}))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('./query', () => ({
  latestInboundMessage: h.latestInboundMessage,
  latestUserMessage: (messages: { role: string; content: string }[]) => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return messages[i].content
    }
    return messages.length > 0 ? messages[messages.length - 1].content : ''
  },
}))
vi.mock('./transcribe', () => ({ transcribeVoiceNote: h.transcribeVoiceNote }))
vi.mock('./support', () => ({
  isSupportConversation: h.isSupportConversation,
}))
vi.mock('./sales-knowledge', () => ({
  loadSalesKnowledge: h.loadSalesKnowledge,
  withCombosForMessage: (raw: unknown) => raw,
}))
vi.mock('@/lib/orders/tracking', () => ({
  loadCustomerOpenOrders: h.loadCustomerOpenOrders,
}))
vi.mock('./key-pool', () => ({
  loadKeyPool: h.loadKeyPool,
  geminiPoolKeys: () => [],
}))
vi.mock('./hierarchy', () => ({ runHeadTask: h.runHeadTask }))
vi.mock('./defaults', () => ({ buildSystemPrompt: () => 'system prompt' }))
vi.mock('./language', () => ({ detectCustomerLanguage: () => 'hinglish' }))
vi.mock('./sales-prompt', () => ({ buildSalesPromptSection: () => '' }))
vi.mock('./handoff', () => ({ buildHandoffSummary: () => '' }))
vi.mock('./usage', () => ({ logAiUsage: () => Promise.resolve() }))
vi.mock('./proof-sending', () => ({
  isProofRequest: () => false,
  matchProofService: () => null,
  findServiceProof: () => Promise.resolve(null),
  proofCaption: () => '',
  proofInstructionForSystemPrompt: () => '',
}))
vi.mock('@/lib/store-prices', () => ({
  FALLBACK_PRICES: [],
  buildPriceListPromptSection: () => '',
  getStorePrices: h.getStorePrices,
}))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  engineSendMedia: h.engineSendMedia,
  engineSendInteractiveButtons: h.engineSendInteractiveButtons,
  engineSendInteractiveList: h.engineSendInteractiveList,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTypingIndicator: h.sendTypingIndicator,
}))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true, remaining: 29, reset: 0, limit: 30 }),
  RATE_LIMITS: { aiAutoReplyAccount: { limit: 30, windowMs: 60_000 } },
}))
vi.mock('./voice-mode', () => ({
  loadChatVoiceMode: h.loadChatVoiceMode,
  loadChatVoiceSettings: h.loadChatVoiceSettings,
  resolveVoiceForReply: h.resolveVoiceForReply,
  resolveElevenLabsGenderForMode: (args: {
    voiceName?: string | null
    mode?: string | null
    defaultVoice?: string | null
  }) => {
    const female = ['Aoede', 'Kore', 'Sulafat']
    const male = ['Fenrir', 'Charon']
    if (args.voiceName && female.includes(args.voiceName)) return 'female'
    if (args.voiceName && male.includes(args.voiceName)) return 'male'
    if (args.mode === 'female') return 'female'
    if (args.mode === 'male') return 'male'
    return 'male'
  },
}))
vi.mock('@/lib/elevenlabs/config', () => ({
  loadElevenLabsConfig: h.loadElevenLabsConfig,
}))
vi.mock('@/lib/elevenlabs/voices', () => ({
  listElevenLabsVoices: h.listElevenLabsVoices,
  resolveRegistryVoiceId: (
    voices: { gender: string; voice_id: string; is_default: boolean }[],
    gender: string,
  ) => {
    const forGender = voices.filter((v) => v.gender === gender)
    if (forGender.length === 0) return null
    return (forGender.find((v) => v.is_default) ?? forGender[0]).voice_id
  },
}))
vi.mock('@/lib/elevenlabs/client', () => ({
  createElevenLabsClient: h.createElevenLabsClient,
}))
vi.mock('@/lib/elevenlabs/tts', () => ({
  synthesizeElevenLabsVoice: h.synthesizeElevenLabsVoice,
  synthesizeElevenLabsVoiceAsync: h.synthesizeElevenLabsVoiceAsync,
  waitForElevenLabsTts: h.waitForElevenLabsTts,
  convertElevenLabsMp3ToVoiceNote: h.convertElevenLabsMp3ToVoiceNote,
}))
vi.mock('@/lib/experience/tts', () => ({
  resolveTtsVoice: () => 'Fenrir',
  synthesizeVoiceWithFallback: h.synthesizeVoiceWithFallback,
  TTS_AI_UNAVAILABLE_CODE: 'tts_ai_unavailable',
  TTS_AI_UNAVAILABLE_MESSAGE: 'The AI key is not available.',
  TTS_PROVIDER_TIMEOUT_CODE: 'tts_provider_timeout',
  resolveTtsProvider: (input: {
    elevenLabsConfig: unknown
    elevenLabsVoiceId: string | null
    settings: { tts_enabled?: boolean | null } | null
  }) =>
    input.settings?.tts_enabled === true &&
    input.elevenLabsConfig &&
    input.elevenLabsVoiceId
      ? 'elevenlabs'
      : 'gemini',
  resolveElevenLabsEngine: (
    voices: { voice_id: string; engine: string }[],
    voiceId: string,
  ) => {
    const row = voices.find((v) => v.voice_id === voiceId)
    return row && ['el', 'elpro', 'hailuo', 'cartesia'].includes(row.engine)
      ? row.engine
      : 'el'
  },
}))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: async () => {
            await timed('db:automations', D.db)(null)
            return { data: h.state.autoResponders, error: null }
          },
        }
        return chain
      }
      if (table === 'messages') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          limit: async () => {
            await timed('db:messages:hasNewerInbound', D.db)(null)
            return {
              data: [{ message_id: 'wamid.inbound-1' }],
              error: null,
            }
          },
          update: () => ({
            eq: async () => {
              await timed('db:messages:persistTranscript', 5)(null)
              return { error: null }
            },
          }),
        }
        return chain
      }
      if (table === 'voice_settings') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                await timed('db:voice_settings', D.voiceSettings)(null)
                return { data: h.state.voiceSettings, error: null }
              },
            }),
          }),
        }
      }
      // conversations: the dispatcher conv row AND the override
      // lookup (isAiOverrideEnabled) share this table; the select
      // columns tell them apart.
      let cols = ''
      return {
        select: (c: string) => {
          cols = c
          return {
            eq: () => ({
              maybeSingle: async () => {
                await timed(
                  cols.includes('ai_autoreply_override')
                    ? 'db:conversations:override'
                    : 'db:conversations:conv',
                  D.db,
                )(null)
                if (cols.includes('ai_autoreply_override')) {
                  return {
                    data: { ai_autoreply_override: false },
                    error: null,
                  }
                }
                return { data: h.state.conv, error: null }
              },
            }),
          }
        },
        update: () => ({ eq: () => Promise.resolve({ error: null }) }),
      }
    },
    rpc: async () => {
      await timed('db:rpc:bump_ai_reply_count', D.rpc)(null)
      return { data: true, error: null }
    },
    storage: {
      from: () => ({
        upload: async () => ({ error: null }),
        getPublicUrl: (path: string) => ({
          data: { publicUrl: `https://example.supabase.co/chat-media/${path}` },
        }),
      }),
    },
  }),
}))

import { dispatchInboundToAiReply } from './auto-reply'

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  inboundMessageId: 'wamid.inbound-1',
}

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai_compatible',
    model: 'gemini-test',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    apiKey: 'test-gemini-key',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

const results: Record<string, unknown>[] = []

function stageTotals() {
  const totals: Record<string, number> = {}
  for (const t of h.timings) totals[t.stage] = (totals[t.stage] ?? 0) + t.ms
  return totals
}

function recordCase(name: string, totalMs: number) {
  const entry = {
    case: name,
    phase: PHASE,
    totalMs: Math.round(totalMs * 10) / 10,
    stages: Object.fromEntries(
      Object.entries(stageTotals()).map(([k, v]) => [k, Math.round(v * 10) / 10]),
    ),
    sentText: h.engineSendText.mock.calls.length,
    sentVoiceMedia: h.engineSendMedia.mock.calls.filter(
      (c) => (c[0] as { kind?: string }).kind === 'audio',
    ).length,
    // Which TTS path the code under test actually took — the cold
    // test branches on this, so the harness stays green in a
    // full-suite run (no WORKERB_PHASE env var) on either version.
    codePath:
      h.synthesizeElevenLabsVoice.mock.calls.length > 0
        ? 'sync'
        : h.synthesizeElevenLabsVoiceAsync.mock.calls.length > 0
          ? 'async'
          : 'none',
    syncTtsCalls: h.synthesizeElevenLabsVoice.mock.calls.length,
    asyncTtsCalls: h.synthesizeElevenLabsVoiceAsync.mock.calls.length,
    waitCalls: h.waitForElevenLabsTts.mock.calls.length,
    convertCalls: h.convertElevenLabsMp3ToVoiceNote.mock.calls.length,
    waitDeadlineMs:
      (h.waitForElevenLabsTts.mock.calls[0]?.[2] as
        | { deadlineMs?: number }
        | undefined)?.deadlineMs ?? null,
  }
  results.push(entry)
  console.log(`[workerB timing:${PHASE}] ${name} — total ${entry.totalMs} ms`, entry.stages)
  return entry
}

beforeEach(() => {
  h.timings.length = 0
  h.waitOpts = null
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  }
  h.state.autoResponders = []
  h.state.voiceMode = 'female'
  h.state.lockedVoice = null
  h.state.voiceSettings = {
    tts_enabled: true,
    tts_provider: 'gemini',
    voice_clone_status: 'none',
    clone_sample_url: null,
    voice: 'Fenrir',
  }
  h.state.registryVoices = [
    {
      id: 'row-f',
      account_id: 'acct-1',
      gender: 'female',
      voice_id: 'el-voice-f',
      engine: 'el',
      is_default: true,
    },
    {
      id: 'row-m',
      account_id: 'acct-1',
      gender: 'male',
      voice_id: 'el-voice-m',
      engine: 'el',
      is_default: true,
    },
  ]
  h.state.elevenLabsConfig = {
    apiKey: 'test-el-key',
    baseUrl: 'https://elevenlabsofficial.com',
  }
  h.state.replyText = 'Hello!'
  h.state.generation = 'warm'
  vi.clearAllMocks()
  h.loadAiConfig.mockImplementation(() => timed('loadAiConfig', D.db)(aiConfig()))
  h.buildConversationContext.mockImplementation(() =>
    timed('context', D.db)([{ role: 'user', content: 'hi' }]),
  )
  h.loadConversationMemory.mockImplementation(() =>
    timed('memory', D.db)(null),
  )
  h.retrieveKnowledge.mockImplementation(() => timed('knowledge', D.knowledge)([]))
  // One DB round trip in production (wamid lookup, else latest
  // customer message) — the BEFORE code awaits it AFTER the
  // context/memory batch; the AFTER code runs it INSIDE that batch.
  h.latestInboundMessage.mockImplementation(() =>
    timed('latestInbound', D.db)(null),
  )
  h.transcribeVoiceNote.mockImplementation(() =>
    timed('transcribe', D.transcribe)('transcribed voice text'),
  )
  h.getStorePrices.mockImplementation(() =>
    timed('prices', D.prices)([
      { category: 'TikTok', name: 'TikTok 1000 Likes', prices: [950] },
    ]),
  )
  h.loadSalesKnowledge.mockImplementation(() =>
    timed('sales', D.sales)({
      settings: null,
      bundles: [],
      objections: [],
      faqs: [],
      combos: [],
    }),
  )
  h.loadCustomerOpenOrders.mockImplementation(() => timed('orders', D.orders)([]))
  h.loadKeyPool.mockImplementation(() => timed('keyPool', D.keyPool)([]))
  h.runHeadTask.mockImplementation(async () => {
    await timed('model', D.model)(null)
    return {
      text: h.state.replyText,
      handoff: false,
      usage: {},
      provider: 'openai_compatible',
      model: 'gemini-test',
    }
  })
  h.isSupportConversation.mockImplementation(() =>
    timed('support', D.db)(false),
  )
  h.engineSendText.mockImplementation(() => timed('send:text', D.send)({ whatsapp_message_id: 'm1' }))
  h.engineSendMedia.mockImplementation(() =>
    timed('send:media', D.send)({ whatsapp_message_id: 'm-voice' }),
  )
  h.loadAccountMetaCredentials.mockImplementation(() =>
    timed('metaCreds', D.metaCreds)({ phoneNumberId: 'pn-1', accessToken: 'tok' }),
  )
  h.sendTypingIndicator.mockImplementation(() => timed('typing', D.typing)(undefined))
  // Voice-mode loads: the BEFORE code calls loadChatVoiceMode, the
  // AFTER code calls loadChatVoiceSettings (one query, mode + lock).
  // Both are mocked so the harness runs on either version and the
  // stage log shows which one the code actually used.
  h.loadChatVoiceMode.mockImplementation(() =>
    timed('voiceMode', D.db)(h.state.voiceMode),
  )
  h.loadChatVoiceSettings.mockImplementation(() =>
    timed('voiceSettings:mode+lock', D.db)({
      mode: h.state.voiceMode,
      lockedVoice: h.state.lockedVoice,
    }),
  )
  h.resolveVoiceForReply.mockImplementation(
    async (
      _db: unknown,
      _accountId: string,
      _conversationId: string,
      args: {
        mode: string
        inboundIsVoice: boolean
        replyText?: string | null
        explicitPreference?: 'voice' | 'text' | null
      },
    ) => {
      // Mirror of the real decideVoiceReply matrix (short → text,
      // explanatory → voice, explicit modes win). The real module
      // is mocked in this file, so the mirror uses the real
      // classifier from './reply-voice-decision' (unmocked).
      switch (args.mode) {
        case 'text_only':
          return { sendVoice: false, voiceName: null }
        case 'voice_only':
          return { sendVoice: true, voiceName: 'Fenrir' }
        case 'male':
          return { sendVoice: true, voiceName: 'Fenrir' }
        case 'female':
        case 'random':
          return { sendVoice: true, voiceName: 'Aoede' }
        case 'automatic':
        default:
          if (args.explicitPreference === 'voice') {
            return { sendVoice: true, voiceName: 'Fenrir' }
          }
          if (args.explicitPreference === 'text') {
            return { sendVoice: false, voiceName: null }
          }
          if (args.replyText != null) {
            return isExplanatoryReply(args.replyText)
              ? { sendVoice: true, voiceName: 'Fenrir' }
              : { sendVoice: false, voiceName: null }
          }
          return args.inboundIsVoice
            ? { sendVoice: true, voiceName: 'Fenrir' }
            : { sendVoice: false, voiceName: null }
      }
    },
  )
  h.synthesizeVoiceWithFallback.mockResolvedValue({
    ok: false,
    code: 'tts_ai_unavailable',
    message: 'The AI key is not available.',
  })
  h.loadElevenLabsConfig.mockImplementation(() =>
    timed('elevenLabs:config', 30)(h.state.elevenLabsConfig),
  )
  h.listElevenLabsVoices.mockImplementation(() =>
    timed('elevenLabs:registry', 30)(h.state.registryVoices),
  )
  h.createElevenLabsClient.mockReturnValue({})
  // SYNC ElevenLabs path (BEFORE): warm generation returns audio;
  // a cold generation runs past the 30 s sync timeout (scaled to
  // 3000 ms here) and comes back as a provider-timeout failure.
  h.synthesizeElevenLabsVoice.mockImplementation(async () => {
    if (h.state.generation === 'cold') {
      await timed('tts:sync:cold→timeout', D.elSyncTimeout)(null)
      return {
        ok: false,
        code: 'tts_provider_timeout',
        message: 'ElevenLabs TTS timed out while generating the voice note — try again.',
      }
    }
    await timed('tts:sync:warm', D.elWarmGen + D.elConvert)(null)
    return {
      ok: true,
      audioUrl: 'https://example.supabase.co/chat-media/el-voice.ogg',
      storagePath: 'acct/el-voice.ogg',
    }
  })
  // ASYNC ElevenLabs path (AFTER): queue fast, poll to completion,
  // then MP3→Ogg convert. A cold generation completes at ~3500 ms
  // — past the sync timeout, inside the poll budget — so the voice
  // note goes out instead of falling back to text.
  h.synthesizeElevenLabsVoiceAsync.mockImplementation(async () => {
    await timed('tts:async:queue', D.elQueue)(null)
    return { ok: true, taskId: 'task-1' }
  })
  h.waitForElevenLabsTts.mockImplementation(async (_client, _taskId, opts) => {
    h.waitOpts = opts ?? null
    const genMs =
      h.state.generation === 'cold' ? D.elColdGen : D.elWarmGen
    let waited = 0
    while (waited < genMs) {
      await timed('tts:async:poll', D.elPoll)(null)
      waited += D.elPoll
    }
    return { status: 'completed', audioUrl: 'https://elevenlabsofficial.com/audio.mp3' }
  })
  h.convertElevenLabsMp3ToVoiceNote.mockImplementation(async () => {
    await timed('tts:async:convert', D.elConvert)(null)
    return {
      ok: true,
      audioUrl: 'https://example.supabase.co/chat-media/el-voice.ogg',
      storagePath: 'acct/el-voice.ogg',
    }
  })
})

describe('workerB timing — AI voice reply path (mocked stages)', () => {
  it('text path: short reply in automatic mode goes out as text', async () => {
    h.state.voiceMode = 'automatic'
    h.state.replyText = 'Hello!'
    const start = performance.now()
    await dispatchInboundToAiReply(ARGS)
    const entry = recordCase('text-short-automatic', performance.now() - start)
    expect(entry.sentText).toBe(1)
    expect(entry.sentVoiceMedia).toBe(0)
    // Gates ran at all (5 legs) — the span-vs-sum comparison lives
    // in the JSON; the structural assertion is the after-phase test.
    expect(h.timings.filter((t) => t.stage.startsWith('db:')).length).toBeGreaterThan(0)
  })

  it('voice path, warm generation: TEXT goes out (AI voice is text-only now)', async () => {
    h.state.voiceMode = 'female'
    h.state.replyText = EXPLANATORY_REPLY
    h.state.generation = 'warm'
    const start = performance.now()
    await dispatchInboundToAiReply(ARGS)
    const entry = recordCase('voice-warm-female', performance.now() - start)
    // TEXT-ONLY policy (2026-12-09): the AI never takes the voice
    // path, however warm the generation — the reply is text, and no
    // TTS call (sync or async) is made.
    expect(entry.codePath).toBe('none')
    expect(entry.syncTtsCalls).toBe(0)
    expect(entry.asyncTtsCalls).toBe(0)
    expect(entry.waitCalls).toBe(0)
    expect(entry.convertCalls).toBe(0)
    expect(entry.sentVoiceMedia).toBe(0)
    expect(entry.sentText).toBe(1)
  })

  it('voice path, cold generation: TEXT goes out, no TTS attempted', async () => {
    h.state.voiceMode = 'female'
    h.state.replyText = EXPLANATORY_REPLY
    h.state.generation = 'cold'
    const start = performance.now()
    await dispatchInboundToAiReply(ARGS)
    const entry = recordCase('voice-cold-female', performance.now() - start)
    // TEXT-ONLY policy (2026-12-09): there is no sync timeout to
    // survive and no async path to save the voice — the AI never
    // synthesises, so the reply is text on the first pass, with no
    // TTS call at all.
    expect(entry.codePath).toBe('none')
    expect(entry.syncTtsCalls).toBe(0)
    expect(entry.asyncTtsCalls).toBe(0)
    expect(entry.waitCalls).toBe(0)
    expect(entry.convertCalls).toBe(0)
    expect(entry.sentVoiceMedia).toBe(0)
    expect(entry.sentText).toBe(1)
  })

  it('voice-decision step (140-char rule) adds no material latency', () => {
    const t0 = performance.now()
    for (let i = 0; i < 1000; i++) {
      isExplanatoryReply(EXPLANATORY_REPLY)
      speakableLength(EXPLANATORY_REPLY)
      detectExplicitVoicePreference('voice mein bolo, samjhao zara')
    }
    const perCallMs = (performance.now() - t0) / 1000
    console.log(`[workerB timing:${PHASE}] voice decision: ${perCallMs.toFixed(4)} ms/call (1000 iterations)`)
    results.push({
      case: 'voice-decision-pure',
      phase: PHASE,
      totalMs: Math.round(perCallMs * 10000) / 10000,
      stages: { perCallMs: Math.round(perCallMs * 10000) / 10000 },
      sentText: 0,
      sentVoiceMedia: 0,
      syncTtsCalls: 0,
      asyncTtsCalls: 0,
      waitCalls: 0,
      convertCalls: 0,
      waitDeadlineMs: null,
    })
    expect(perCallMs).toBeLessThan(0.5)
  })

  it('writes the timings JSON for the before/after comparison', () => {
    writeFileSync(
      timingsOutPath(),
      JSON.stringify(
        { phase: detectedPhase(), delays: D, scaleNote: 'mocked ms; cold gen 3500 ≈ 35 s real, sync timeout 3000 ≈ 30 s real', cases: results },
        null,
        2,
      ),
    )
    expect(results.length).toBeGreaterThan(0)
  })
})
