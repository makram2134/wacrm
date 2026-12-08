import { describe, expect, it } from 'vitest'
import {
  PROTECTED_TEMPLATE_NAME,
  canDeleteUrduTemplate,
  canEditUrduTemplate,
  canMarkUrduTemplateSubmitted,
  containsUrduScript,
  validateUrduTemplateInput,
} from './urdu-templates'

const URDU_BODY = 'السلام علیکم! آپ کا آرڈر تیار ہے۔ شکریہ!'

describe('containsUrduScript', () => {
  it('accepts Urdu text and rejects Latin-only text', () => {
    expect(containsUrduScript(URDU_BODY)).toBe(true)
    expect(containsUrduScript('Hello, your order is ready!')).toBe(false)
    expect(containsUrduScript('')).toBe(false)
  })

  it('accepts mixed text with at least one Urdu character', () => {
    expect(containsUrduScript('Order 123 تیار ہے')).toBe(true)
  })
})

describe('validateUrduTemplateInput', () => {
  it('accepts a valid draft and defaults the category to utility', () => {
    const result = validateUrduTemplateInput({
      name: 'order_ready',
      body: URDU_BODY,
    })
    expect(result.ok).toBe(true)
    expect(result.value).toEqual({
      name: 'order_ready',
      body: URDU_BODY,
      category: 'utility',
    })
  })

  it('lowercases and trims the name', () => {
    const result = validateUrduTemplateInput({
      name: '  Order_Ready ',
      body: URDU_BODY,
      category: 'marketing',
    })
    expect(result.ok).toBe(true)
    expect(result.value?.name).toBe('order_ready')
    expect(result.value?.category).toBe('marketing')
  })

  it('rejects a missing name and a missing body', () => {
    const result = validateUrduTemplateInput({})
    expect(result.ok).toBe(false)
    expect(result.errors).toContain('name is required')
    expect(result.errors).toContain('body is required')
  })

  it('rejects names with spaces, dashes or uppercase-only shapes', () => {
    for (const name of ['order ready', 'order-ready', 'order.ready']) {
      const result = validateUrduTemplateInput({ name, body: URDU_BODY })
      expect(result.ok).toBe(false)
      expect(result.errors.join(' ')).toContain('lowercase letters')
    }
  })

  it('rejects the protected follow-up template name', () => {
    const result = validateUrduTemplateInput({
      name: PROTECTED_TEMPLATE_NAME,
      body: URDU_BODY,
    })
    expect(result.ok).toBe(false)
    expect(result.errors.join(' ')).toContain(PROTECTED_TEMPLATE_NAME)
  })

  it('rejects a Latin-only body', () => {
    const result = validateUrduTemplateInput({
      name: 'order_ready',
      body: 'Hello, your order is ready!',
    })
    expect(result.ok).toBe(false)
    expect(result.errors).toContain('body must contain Urdu script')
  })

  it('rejects a body over 1024 characters', () => {
    const result = validateUrduTemplateInput({
      name: 'order_ready',
      body: 'ا'.repeat(1025),
    })
    expect(result.ok).toBe(false)
    expect(result.errors.join(' ')).toContain('at most 1024')
  })

  it('rejects an unknown category', () => {
    const result = validateUrduTemplateInput({
      name: 'order_ready',
      body: URDU_BODY,
      category: 'promotional',
    })
    expect(result.ok).toBe(false)
    expect(result.errors.join(' ')).toContain('category must be one of')
  })

  it('accepts every Meta category', () => {
    for (const category of ['utility', 'marketing', 'authentication']) {
      const result = validateUrduTemplateInput({
        name: 'order_ready',
        body: URDU_BODY,
        category,
      })
      expect(result.ok).toBe(true)
    }
  })
})

describe('draft-only guards', () => {
  it('only drafts are editable, deletable or submittable', () => {
    for (const status of ['submitted', 'approved', 'rejected'] as const) {
      expect(canEditUrduTemplate(status)).toBe(false)
      expect(canDeleteUrduTemplate(status)).toBe(false)
      expect(canMarkUrduTemplateSubmitted(status)).toBe(false)
    }
    expect(canEditUrduTemplate('draft')).toBe(true)
    expect(canDeleteUrduTemplate('draft')).toBe(true)
    expect(canMarkUrduTemplateSubmitted('draft')).toBe(true)
  })
})
