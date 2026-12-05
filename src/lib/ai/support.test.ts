import { describe, it, expect } from 'vitest'
import { isSupportConversation, SUPPORT_TAG_NAME } from './support'

/**
 * Minimal hand-rolled Supabase chain mock. The tags query ends in
 * `.maybeSingle()`; the contact_tags count query is awaited directly
 * on the chain, so the chain is thenable and resolves to { count }.
 */
function makeDb(opts: {
  tag?: { id: string } | null
  tagError?: { message: string } | null
  count?: number
  ctError?: { message: string } | null
  throwOnFrom?: boolean
}) {
  const calls: string[] = []
  const chain: Record<string, unknown> = {}
  chain.select = (...a: unknown[]) => {
    calls.push(`select:${JSON.stringify(a)}`)
    return chain
  }
  chain.eq = (...a: unknown[]) => {
    calls.push(`eq:${JSON.stringify(a)}`)
    return chain
  }
  chain.ilike = (...a: unknown[]) => {
    calls.push(`ilike:${JSON.stringify(a)}`)
    return chain
  }
  chain.limit = (...a: unknown[]) => {
    calls.push(`limit:${JSON.stringify(a)}`)
    return chain
  }
  chain.maybeSingle = () =>
    Promise.resolve({ data: opts.tag ?? null, error: opts.tagError ?? null })
  // Awaiting the chain (contact_tags count query) resolves { count, error }.
  chain.then = (resolve: (v: unknown) => void) =>
    resolve({ count: opts.count ?? 0, error: opts.ctError ?? null })
  const db = {
    from: (table: string) => {
      calls.push(`from:${table}`)
      if (opts.throwOnFrom) throw new Error('db down')
      return chain
    },
  }
  return { db: db as never, calls }
}

describe('isSupportConversation', () => {
  it('returns true when the Support tag exists and is on the contact', async () => {
    const { db, calls } = makeDb({ tag: { id: 'tag-1' }, count: 1 })
    await expect(
      isSupportConversation(db, 'acc-1', 'contact-1'),
    ).resolves.toBe(true)
    expect(calls).toContain(`ilike:${JSON.stringify(['name', SUPPORT_TAG_NAME])}`)
    expect(calls).toContain(`eq:${JSON.stringify(['tag_id', 'tag-1'])}`)
  })

  it('returns false when the contact does not carry the tag', async () => {
    const { db } = makeDb({ tag: { id: 'tag-1' }, count: 0 })
    await expect(
      isSupportConversation(db, 'acc-1', 'contact-1'),
    ).resolves.toBe(false)
  })

  it('returns false when no Support tag exists yet (feature inert)', async () => {
    const { db } = makeDb({ tag: null, count: 0 })
    await expect(
      isSupportConversation(db, 'acc-1', 'contact-1'),
    ).resolves.toBe(false)
  })

  it('fails open (false) on a tag lookup error', async () => {
    const { db } = makeDb({ tagError: { message: 'boom' } })
    await expect(
      isSupportConversation(db, 'acc-1', 'contact-1'),
    ).resolves.toBe(false)
  })

  it('fails open (false) on a contact_tags error', async () => {
    const { db } = makeDb({ tag: { id: 'tag-1' }, ctError: { message: 'boom' } })
    await expect(
      isSupportConversation(db, 'acc-1', 'contact-1'),
    ).resolves.toBe(false)
  })

  it('fails open (false) when the client throws', async () => {
    const { db } = makeDb({ throwOnFrom: true })
    await expect(
      isSupportConversation(db, 'acc-1', 'contact-1'),
    ).resolves.toBe(false)
  })
})
