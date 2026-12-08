import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  CHANNEL_URL,
  composerText,
  createChannelPost,
  deleteChannelPost,
  listChannelPosts,
  updateChannelPost,
  validateChannelPostInput,
  validateChannelPostPatch,
} from './channel-posts'

const POST = {
  id: 'post-1',
  account_id: 'acct-1',
  title: 'Sale!',
  body_text: 'TikTok Likes Rs 150',
  link_url: 'https://ah-vision-store.vercel.app/',
  status: 'draft',
  created_at: '2026-12-08T00:00:00.000Z',
  posted_at: null,
}

/**
 * Chainable stub of the Supabase query builder. Every method returns
 * the same builder; awaiting it (the list path) resolves the
 * configured list result, while `.single()` resolves the result for
 * the last write op (insert/update). Delete ends in an awaited
 * `{ error }`.
 */
function stubDb(handlers: {
  select?: unknown
  selectError?: unknown
  insert?: unknown
  insertError?: unknown
  update?: unknown
  updateError?: unknown
  deleteError?: unknown
}) {
  const calls: { method: string; payload?: unknown }[] = []
  let lastOp: 'insert' | 'update' | 'delete' | null = null

  const builder: Record<string, unknown> = {}
  builder.from = (_table: string) => {
    calls.push({ method: 'from', payload: _table })
    return builder
  }
  builder.select = (...args: unknown[]) => {
    calls.push({ method: 'select', payload: args })
    return builder
  }
  builder.eq = () => builder
  builder.order = () => builder
  builder.insert = (payload: unknown) => {
    calls.push({ method: 'insert', payload })
    lastOp = 'insert'
    return builder
  }
  builder.update = (payload: unknown) => {
    calls.push({ method: 'update', payload })
    lastOp = 'update'
    return builder
  }
  builder.delete = () => {
    calls.push({ method: 'delete' })
    lastOp = 'delete'
    return builder
  }
  builder.single = async () => {
    if (lastOp === 'insert') {
      return { data: handlers.insert ?? POST, error: handlers.insertError ?? null }
    }
    return { data: handlers.update ?? POST, error: handlers.updateError ?? null }
  }
  // Awaitable (list path + delete path): resolves the list result, or
  // the delete error when the last op was a delete.
  builder.then = (
    resolve: (v: { data: unknown; error: unknown }) => void,
  ) => {
    if (lastOp === 'delete') {
      resolve({ data: null, error: handlers.deleteError ?? null })
    } else {
      resolve({
        data: handlers.select ?? [POST],
        error: handlers.selectError ?? null,
      })
    }
    return undefined as unknown as PromiseLike<unknown>
  }

  const db = {
    from: (table: string) => {
      calls.push({ method: 'from', payload: table })
      return builder
    },
    __calls: calls,
  } as unknown as SupabaseClient & { __calls: { method: string; payload?: unknown }[] }
  return db
}

describe('CHANNEL_URL', () => {
  it('points at the AH Vision WhatsApp Channel', () => {
    expect(CHANNEL_URL).toBe(
      'https://whatsapp.com/channel/0029Vb5xoulHFxP1bXdZ1K3A',
    )
  })
})

describe('validateChannelPostInput', () => {
  it('requires body_text', () => {
    expect(validateChannelPostInput({ body_text: '  ' })).toContain(
      'body_text is required',
    )
    expect(validateChannelPostInput({ body_text: 'ok' })).toEqual([])
  })

  it('rejects a bad link_url and an over-long title', () => {
    expect(
      validateChannelPostInput({ body_text: 'ok', link_url: 'not a url' }),
    ).toContain('link_url must be a valid URL')
    expect(
      validateChannelPostInput({
        body_text: 'ok',
        link_url: 'ftp://example.com/x',
      }),
    ).toContain('link_url must be an http(s) URL')
    expect(
      validateChannelPostInput({ body_text: 'ok', title: 'x'.repeat(201) }),
    ).toContain('title must be 200 characters or fewer')
  })
})

describe('validateChannelPostPatch', () => {
  it('rejects an unknown status and an empty body', () => {
    expect(
      validateChannelPostPatch({ status: 'sent' as never }),
    ).toContain('status must be draft, copied, or posted')
    expect(validateChannelPostPatch({ body_text: ' ' })).toContain(
      'body_text must not be empty',
    )
    expect(validateChannelPostPatch({ status: 'posted' })).toEqual([])
  })
})

describe('composerText', () => {
  it('joins title, body, and link with blank lines, skipping empties', () => {
    expect(composerText(POST)).toBe(
      'Sale!\n\nTikTok Likes Rs 150\n\nhttps://ah-vision-store.vercel.app/',
    )
    expect(
      composerText({ title: null, body_text: 'Only body', link_url: null }),
    ).toBe('Only body')
  })
})

describe('listChannelPosts', () => {
  it('returns the rows newest first', async () => {
    const db = stubDb({})
    const posts = await listChannelPosts(db, 'acct-1')
    expect(posts).toHaveLength(1)
    expect(posts[0].id).toBe('post-1')
  })

  it('treats a missing table (migration 076 not applied) as no posts', async () => {
    const db = stubDb({
      select: null,
      selectError: {
        code: '42P01',
        message: 'relation "public.channel_posts" does not exist',
      },
    })
    await expect(listChannelPosts(db, 'acct-1')).resolves.toEqual([])
  })

  it('throws other DB errors', async () => {
    const db = stubDb({
      select: null,
      selectError: { code: 'XX000', message: 'boom' },
    })
    await expect(listChannelPosts(db, 'acct-1')).rejects.toMatchObject({
      message: 'boom',
    })
  })
})

describe('createChannelPost', () => {
  it('inserts a draft and returns it', async () => {
    const db = stubDb({})
    const post = await createChannelPost(db, 'acct-1', {
      title: 'Sale!',
      body_text: 'TikTok Likes Rs 150',
    })
    expect(post.id).toBe('post-1')
    const insertCall = db.__calls.find((c) => c.method === 'insert')
    expect(insertCall?.payload).toMatchObject({
      account_id: 'acct-1',
      title: 'Sale!',
      body_text: 'TikTok Likes Rs 150',
      status: 'draft',
    })
  })

  it('rejects invalid input without touching the DB', async () => {
    const db = stubDb({})
    await expect(
      createChannelPost(db, 'acct-1', { body_text: '   ' }),
    ).rejects.toThrow('body_text is required')
    expect(db.__calls.some((c) => c.method === 'insert')).toBe(false)
  })
})

describe('updateChannelPost', () => {
  it('stamps posted_at when marking posted', async () => {
    const db = stubDb({})
    await updateChannelPost(db, 'acct-1', 'post-1', { status: 'posted' })
    const updateCall = db.__calls.find((c) => c.method === 'update')
    expect(updateCall?.payload).toMatchObject({ status: 'posted' })
    expect(
      (updateCall?.payload as Record<string, unknown>).posted_at,
    ).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('clears posted_at when moving back to draft', async () => {
    const db = stubDb({})
    await updateChannelPost(db, 'acct-1', 'post-1', { status: 'draft' })
    const updateCall = db.__calls.find((c) => c.method === 'update')
    expect(updateCall?.payload).toMatchObject({
      status: 'draft',
      posted_at: null,
    })
  })

  it('rejects an invalid status', async () => {
    const db = stubDb({})
    await expect(
      updateChannelPost(db, 'acct-1', 'post-1', { status: 'sent' as never }),
    ).rejects.toThrow('status must be draft, copied, or posted')
  })
})

describe('deleteChannelPost', () => {
  it('deletes and surfaces DB errors', async () => {
    const db = stubDb({})
    await expect(
      deleteChannelPost(db, 'acct-1', 'post-1'),
    ).resolves.toBeUndefined()
    const failing = stubDb({ deleteError: { message: 'boom' } })
    await expect(
      deleteChannelPost(failing, 'acct-1', 'post-1'),
    ).rejects.toMatchObject({ message: 'boom' })
  })
})
