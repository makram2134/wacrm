import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  buildTranslatePrompt,
  parseTranslations,
  translateBroadcast,
} from './translate'
import type { AiConfig } from '@/lib/ai/types'

vi.mock('@/lib/ai/generate', () => ({
  generateReply: vi.fn(),
}))

import { generateReply } from '@/lib/ai/generate'

const mockedGenerateReply = vi.mocked(generateReply)

const config = { provider: 'openai', model: 'gpt-test' } as unknown as AiConfig

const GOOD_RAW =
  '[URDU]\nٹک ٹاک لائکس صرف 150 روپے میں!\n[/URDU]\n' +
  '[ROMAN]\nTikTok Likes sirf Rs 150 mein!\n[/ROMAN]'

describe('buildTranslatePrompt', () => {
  it('includes the source text, the two delimited sections, and the price rule', () => {
    const prompt = buildTranslatePrompt('TikTok 1000 Likes Rs 150')
    expect(prompt).toContain('TikTok 1000 Likes Rs 150')
    expect(prompt).toContain('[URDU]')
    expect(prompt).toContain('[ROMAN]')
    expect(prompt).toContain('never convert, round, or invent a price')
  })
})

describe('parseTranslations', () => {
  it('extracts both sections', () => {
    expect(parseTranslations(GOOD_RAW)).toEqual({
      ur: 'ٹک ٹاک لائکس صرف 150 روپے میں!',
      urRoman: 'TikTok Likes sirf Rs 150 mein!',
    })
  })

  it('tolerates extra text around the sections', () => {
    const raw = `Sure! Here you go:\n${GOOD_RAW}\nHope that helps!`
    expect(parseTranslations(raw).ur).toBe('ٹک ٹاک لائکس صرف 150 روپے میں!')
    expect(parseTranslations(raw).urRoman).toBe('TikTok Likes sirf Rs 150 mein!')
  })

  it('returns empty strings for missing sections', () => {
    expect(parseTranslations('no sections here')).toEqual({
      ur: '',
      urRoman: '',
    })
    expect(
      parseTranslations('[URDU]\nonly urdu\n[/URDU]'),
    ).toEqual({ ur: 'only urdu', urRoman: '' })
  })
})

describe('translateBroadcast', () => {
  beforeEach(() => {
    mockedGenerateReply.mockReset()
  })

  it('returns both translations from the model output', async () => {
    mockedGenerateReply.mockResolvedValue({
      text: GOOD_RAW,
      handoff: false,
      usage: null,
    })
    await expect(
      translateBroadcast(config, 'TikTok 1000 Likes Rs 150'),
    ).resolves.toEqual({
      ur: 'ٹک ٹاک لائکس صرف 150 روپے میں!',
      urRoman: 'TikTok Likes sirf Rs 150 mein!',
    })
    const args = mockedGenerateReply.mock.calls[0][0]
    expect(args.messages).toEqual([
      { role: 'user', content: 'TikTok 1000 Likes Rs 150' },
    ])
  })

  it('throws when the model omits a section — never fakes a translation', async () => {
    mockedGenerateReply.mockResolvedValue({
      text: '[URDU]\nonly urdu\n[/URDU]',
      handoff: false,
      usage: null,
    })
    await expect(translateBroadcast(config, 'Offer')).rejects.toThrow(
      /did not return both/,
    )
  })

  it('propagates provider failures', async () => {
    mockedGenerateReply.mockRejectedValue(new Error('provider down'))
    await expect(translateBroadcast(config, 'Offer')).rejects.toThrow(
      'provider down',
    )
  })
})
