import { describe, it, expect } from 'vitest'
import { buildSmartReplyPrompt, parseSmartReplies } from './smart-replies'

describe('buildSmartReplyPrompt', () => {
  it('asks for exactly 3 short suggestions in the customer language', () => {
    const prompt = buildSmartReplyPrompt({
      latestCustomerMessage: 'TikTok likes kitne ka hai?',
      recentMessages: [{ role: 'user', content: 'TikTok likes kitne ka hai?' }],
    })
    expect(prompt).toContain('exactly 3 short replies')
    expect(prompt).toContain('same language the customer is writing in')
    expect(prompt).toContain('never invent facts, prices')
    expect(prompt).toContain('Customer: TikTok likes kitne ka hai?')
    expect(prompt).toContain('numbered 1. 2. 3.')
  })

  it('includes the verified service context when given, and no invented prices', () => {
    const prompt = buildSmartReplyPrompt({
      latestCustomerMessage: 'price?',
      recentMessages: [],
      serviceContext: 'TikTok: 1000 Likes — Rs 150',
    })
    expect(prompt).toContain('prices may come ONLY from here')
    expect(prompt).toContain('1000 Likes — Rs 150')
  })

  it('omits the context block when none is given', () => {
    const prompt = buildSmartReplyPrompt({
      latestCustomerMessage: 'hi',
      recentMessages: [],
    })
    expect(prompt).not.toContain('Verified context')
  })
})

describe('parseSmartReplies', () => {
  it('splits numbered lines and strips the numbering', () => {
    expect(
      parseSmartReplies(
        '1. Ji, TikTok 1000 Likes Rs 150 ke hain.\n2. Aap kitne chahiye?\n3. Order confirm kar dein.',
      ),
    ).toEqual([
      'Ji, TikTok 1000 Likes Rs 150 ke hain.',
      'Aap kitne chahiye?',
      'Order confirm kar dein.',
    ])
  })

  it('strips bullets, drops empties, and caps at 3', () => {
    expect(
      parseSmartReplies('- First\n\n* Second\n• Third\n4) Fourth (dropped)'),
    ).toEqual(['First', 'Second', 'Third'])
  })

  it('returns what exists when fewer than 3 — never pads', () => {
    expect(parseSmartReplies('1. Only one')).toEqual(['Only one'])
    expect(parseSmartReplies('')).toEqual([])
    expect(parseSmartReplies('   \n\n  ')).toEqual([])
  })
})
