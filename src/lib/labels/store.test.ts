import { describe, it, expect } from 'vitest'
import {
  syncContactLabels,
  type LabelTagStore,
} from './store'
import type { LabelKey } from '@/lib/labels'

/** In-memory fake of the LabelTagStore port. */
function fakeStore(initial: LabelKey[] = []): {
  store: LabelTagStore
  attached: Set<LabelKey>
} {
  const attached = new Set<LabelKey>(initial)
  const tagIds = new Map<LabelKey, string>()
  for (const key of initial) tagIds.set(key, `tag-${key}`)
  const store: LabelTagStore = {
    listContactLabelKeys: async () => [...attached],
    ensureTag: async (_accountId, key) => {
      if (!tagIds.has(key)) tagIds.set(key, `tag-${key}`)
      return tagIds.get(key) as string
    },
    addContactTag: async (_contactId, tagId) => {
      const key = [...tagIds.entries()].find(([, id]) => id === tagId)?.[0]
      if (!key) return false
      if (attached.has(key)) return false
      attached.add(key)
      return true
    },
    removeContactTag: async (_contactId, tagId) => {
      const key = [...tagIds.entries()].find(([, id]) => id === tagId)?.[0]
      if (key) attached.delete(key)
    },
    findTagId: async (_accountId, key) => tagIds.get(key) ?? null,
  }
  return { store, attached }
}

describe('syncContactLabels', () => {
  it('adds missing labels and reports them applied', async () => {
    const { store, attached } = fakeStore([])
    const out = await syncContactLabels(store, {
      accountId: 'acct-1',
      contactId: 'contact-1',
      labels: ['tiktok_customer', 'interested_customer'],
    })
    expect(out.applied).toEqual(['tiktok_customer', 'interested_customer'])
    expect(out.removed).toEqual([])
    expect(attached.has('tiktok_customer')).toBe(true)
    expect(attached.has('interested_customer')).toBe(true)
  })

  it('removes labels that no longer apply (e.g. payment_pending after payment)', async () => {
    const { store, attached } = fakeStore(['tiktok_customer', 'payment_pending'])
    const out = await syncContactLabels(store, {
      accountId: 'acct-1',
      contactId: 'contact-1',
      labels: ['tiktok_customer', 'deal_completed'],
    })
    expect(out.removed).toEqual(['payment_pending'])
    expect(out.applied).toEqual(['deal_completed'])
    expect(attached.has('payment_pending')).toBe(false)
  })

  it('does nothing when the labels already match', async () => {
    const { store } = fakeStore(['deal_completed'])
    const out = await syncContactLabels(store, {
      accountId: 'acct-1',
      contactId: 'contact-1',
      labels: ['deal_completed'],
    })
    expect(out).toEqual({
      applied: [],
      removed: [],
      alreadyPresent: [],
      failed: [],
    })
  })

  it('collects failures per label instead of throwing', async () => {
    const { store } = fakeStore([])
    const failing: LabelTagStore = {
      ...store,
      ensureTag: async () => {
        throw new Error('db down')
      },
    }
    const out = await syncContactLabels(failing, {
      accountId: 'acct-1',
      contactId: 'contact-1',
      labels: ['tiktok_customer'],
    })
    expect(out.failed).toEqual(['tiktok_customer'])
    expect(out.applied).toEqual([])
  })
})
