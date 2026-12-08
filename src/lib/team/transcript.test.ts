import { describe, it, expect } from 'vitest'
import { transcribeVoiceNoteForMessage } from './transcript'

function fakeDb(rows: Record<string, unknown>[] = []) {
  const calls: { table: string; values: unknown }[] = []
  return {
    calls,
    client: {
      from(table: string) {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          upsert: (values: unknown) => {
            calls.push({ table, values })
            return chain
          },
          single: () =>
            Promise.resolve({ data: rows[0] ?? null, error: null }),
          maybeSingle: () =>
            Promise.resolve({ data: rows[0] ?? null, error: null }),
        }
        // list path: the query itself is awaited (thenable).
        chain.then = (
          resolve: (value: { data: unknown; error: null }) => void,
        ) => resolve({ data: rows, error: null })
        return chain
      },
    },
  }
}

const geminiConfig = {
  provider: 'openai_compatible',
  model: 'gemini-2.0-flash',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
  apiKey: 'test-key',
  systemPrompt: null,
  isActive: true,
  autoReplyEnabled: false,
} as const

const audioMessage = {
  id: 'msg-1',
  conversation_id: 'conv-1',
  contact_id: 'contact-1',
  content_type: 'audio',
  media_url: 'https://example.com/voice.ogg',
  media_type: 'audio/ogg',
}

describe('transcribeVoiceNoteForMessage', () => {
  it('reuses a stored transcript and never calls Gemini', async () => {
    const db = fakeDb([
      {
        id: 'vt-1',
        transcript: 'hello, I want to order',
        source: 'gemini',
      },
    ])
    let calls = 0
    const result = await transcribeVoiceNoteForMessage({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      db: db.client as any,
      accountId: 'acct-1',
      message: audioMessage,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      config: geminiConfig as any,
      transcribe: async () => {
        calls += 1
        return 'should not be called'
      },
    })
    expect(result).toEqual({ transcript: 'hello, I want to order', reused: true })
    expect(calls).toBe(0)
  })

  it('transcribes and saves when no transcript exists', async () => {
    const db = fakeDb([])
    const result = await transcribeVoiceNoteForMessage({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      db: db.client as any,
      accountId: 'acct-1',
      message: audioMessage,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      config: geminiConfig as any,
      transcribe: async () => 'fresh transcript',
    })
    expect(result).toEqual({ transcript: 'fresh transcript', reused: false })
    expect(db.calls).toHaveLength(1)
    expect(db.calls[0].table).toBe('voice_transcripts')
  })

  it('refuses a non-audio message', async () => {
    const db = fakeDb([])
    await expect(
      transcribeVoiceNoteForMessage({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        db: db.client as any,
        accountId: 'acct-1',
        message: { ...audioMessage, content_type: 'text' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        config: geminiConfig as any,
      }),
    ).rejects.toThrow('not a voice note')
  })

  it('refuses when the account is not Gemini-backed', async () => {
    const db = fakeDb([])
    await expect(
      transcribeVoiceNoteForMessage({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        db: db.client as any,
        accountId: 'acct-1',
        message: audioMessage,
        config: {
          ...geminiConfig,
          provider: 'anthropic',
          baseUrl: null,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
      }),
    ).rejects.toThrow('Gemini-backed')
  })

  it('refuses when there is no AI config at all', async () => {
    const db = fakeDb([])
    await expect(
      transcribeVoiceNoteForMessage({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        db: db.client as any,
        accountId: 'acct-1',
        message: audioMessage,
        config: null,
      }),
    ).rejects.toThrow('Gemini-backed')
  })
})
