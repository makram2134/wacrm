import { describe, it, expect } from 'vitest'
import {
  LABEL_BY_KEY,
  LABEL_DEFINITIONS,
  LABEL_KEYS,
  SERVICE_LABEL_KEYS,
  isLabelKey,
  labelColor,
  labelDisplayName,
  labelTagName,
} from './labels'

describe('canonical label taxonomy', () => {
  it('has exactly the 9 specified labels, no more', () => {
    expect([...LABEL_KEYS]).toEqual([
      'tiktok_customer',
      'youtube_customer',
      'instagram_customer',
      'facebook_customer',
      'multi_service_customer',
      'payment_pending',
      'interested_customer',
      'deal_completed',
      'repeat_customer',
    ])
  })

  it('every label has a unique display name and colour', () => {
    const names = LABEL_DEFINITIONS.map((d) => d.name)
    const colors = LABEL_DEFINITIONS.map((d) => d.color)
    expect(new Set(names).size).toBe(names.length)
    expect(new Set(colors).size).toBe(colors.length)
    for (const def of LABEL_DEFINITIONS) {
      expect(def.name.length).toBeGreaterThan(0)
      expect(def.color).toMatch(/^#[0-9a-f]{6}$/)
      expect(LABEL_BY_KEY[def.key]).toBe(def)
    }
  })

  it('service filter keys are the 4 platforms + multi-service', () => {
    expect([...SERVICE_LABEL_KEYS]).toEqual([
      'tiktok_customer',
      'youtube_customer',
      'instagram_customer',
      'facebook_customer',
      'multi_service_customer',
    ])
  })

  it('display-name / colour helpers fall back safely for unknown keys', () => {
    expect(labelDisplayName('tiktok_customer')).toBe('TikTok Customer')
    expect(labelDisplayName('not_a_label')).toBe('not_a_label')
    expect(labelColor('youtube_customer')).toBe('#ff0000')
    expect(labelColor('not_a_label')).toBe('#3b82f6')
    expect(labelTagName('deal_completed')).toBe('deal_completed')
    expect(isLabelKey('repeat_customer')).toBe(true)
    expect(isLabelKey('vip')).toBe(false)
  })
})
