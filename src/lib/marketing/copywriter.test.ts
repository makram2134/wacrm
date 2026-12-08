import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  buildCopywriterPrompt,
  parseVersions,
  generateBroadcastVersions,
  COPYWRITER_MAX_VERSIONS,
} from './copywriter'
import type { AiConfig } from '@/lib/ai/types'

vi.mock('@/lib/ai/generate', () => ({
  generateReply: vi.fn(),
}))

import { generateReply } from '@/lib/ai/generate'

const mockedGenerateReply = vi.mocked(generateReply)

const config = { provider: 'openai', model: 'gpt-test' } as unknown as AiConfig

describe('buildCopywriterPrompt', () => {
  it('includes the offer text and the never-invent-prices rule', () => {
    const prompt = buildCopywriterPrompt('TikTok 1000 Likes Rs 150')
    expect(prompt).toContain('TikTok 1000 Likes Rs 150')
    expect(prompt).toContain('NEVER invent')
    expect(prompt).toContain('5 short offer variants')
    expect(prompt).toContain('300 characters')
  })
})

describe('parseVersions', () => {
  it('parses a numbered list of 5', () => {
    const raw = [
      '1. TikTok Likes sirf Rs 150 me!',
      '2. 1000 Likes, fast delivery!',
      '3. Order karo abhi!',
      '4. Best price guarantee!',
      '5. DM karo order ke liye!',
    ].join('\n')
    expect(parseVersions(raw)).toHaveLength(5)
    expect(parseVersions(raw)[0]).toBe('TikTok Likes sirf Rs 150 me!')
  })

  it('parses bullets and paren numbering, trims empties', () => {
    const raw = '- First version\n\n* Second version\n\n3) Third version\n\n'
    expect(parseVersions(raw)).toEqual([
      'First version',
      'Second version',
      'Third version',
    ])
  })

  it('tolerates fewer than 5 versions', () => {
    expect(parseVersions('1. Only one\n2. Only two')).toEqual([
      'Only one',
      'Only two',
    ])
  })

  it('drops an intro line and joins continuation lines', () => {
    const raw =
      'Here are 5 versions:\n1. First line\ncontinued here\n2. Second version'
    expect(parseVersions(raw)).toEqual([
      'First line continued here',
      'Second version',
    ])
  })

  it('falls back to blank-line splitting when there are no markers', () => {
    const raw = 'First version here\n\nSecond version here'
    expect(parseVersions(raw)).toEqual([
      'First version here',
      'Second version here',
    ])
  })

  it('returns [] for empty input', () => {
    expect(parseVersions('')).toEqual([])
    expect(parseVersions('   \n  ')).toEqual([])
  })
})

describe('generateBroadcastVersions', () => {
  beforeEach(() => {
    mockedGenerateReply.mockReset()
  })

  it('calls generateReply with the copywriter prompt and parses versions', async () => {
    mockedGenerateReply.mockResolvedValue({
      text: '1. A\n2. B\n3. C',
      handoff: false,
      usage: null,
    })
    const versions = await generateBroadcastVersions(
      config,
      'TikTok 1000 Likes Rs 150',
    )
    expect(versions).toEqual(['A', 'B', 'C'])
    const args = mockedGenerateReply.mock.calls[0][0]
    expect(args.config).toBe(config)
    expect(args.systemPrompt).toContain('TikTok 1000 Likes Rs 150')
    expect(args.messages).toEqual([
      { role: 'user', content: 'TikTok 1000 Likes Rs 150' },
    ])
  })

  it('caps the result at 5 versions', async () => {
    mockedGenerateReply.mockResolvedValue({
      text: '1. A\n2. B\n3. C\n4. D\n5. E\n6. F\n7. G',
      handoff: false,
      usage: null,
    })
    const versions = await generateBroadcastVersions(config, 'Offer')
    expect(versions).toHaveLength(COPYWRITER_MAX_VERSIONS)
  })

  it('returns the raw text as one version when it has no list structure', async () => {
    mockedGenerateReply.mockResolvedValue({
      text: 'Just one plain offer line.',
      handoff: false,
      usage: null,
    })
    expect(await generateBroadcastVersions(config, 'Offer')).toEqual([
      'Just one plain offer line.',
    ])
  })

  it('propagates provider failures instead of faking output', async () => {
    mockedGenerateReply.mockRejectedValue(new Error('provider down'))
    await expect(generateBroadcastVersions(config, 'Offer')).rejects.toThrow(
      'provider down',
    )
  })
})
