/**
 * WhatsApp Channel posts (Phase 3, feature 7) — data layer.
 *
 * HONEST LIMIT: Meta offers no Channel posting API, so wacrm cannot
 * auto-post. These rows are drafts + a manual record: the agent
 * copies the composer text, posts it on the Channel by hand, then
 * marks the row `posted`. `status` is never a claim of an API send.
 *
 * The `channel_posts` table lands with migration 076, which may not
 * be applied yet — list treats a missing table as "no posts", never
 * a 500.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { isMissingTableError } from '@/lib/sales/db'

export const CHANNEL_URL =
  'https://whatsapp.com/channel/0029Vb5xoulHFxP1bXdZ1K3A'

export type ChannelPostStatus = 'draft' | 'copied' | 'posted'

export const CHANNEL_POST_STATUSES: ChannelPostStatus[] = [
  'draft',
  'copied',
  'posted',
]

export interface ChannelPost {
  id: string
  account_id: string
  title: string | null
  body_text: string
  link_url: string | null
  status: ChannelPostStatus
  created_at: string
  posted_at: string | null
}

export interface ChannelPostInput {
  title?: string
  body_text: string
  link_url?: string
}

export interface ChannelPostPatch {
  title?: string
  body_text?: string
  link_url?: string | null
  status?: ChannelPostStatus
}

/** Validate a create payload; returns error strings (empty = valid). */
export function validateChannelPostInput(input: ChannelPostInput): string[] {
  const errors: string[] = []
  if (!input.body_text || !input.body_text.trim()) {
    errors.push('body_text is required')
  }
  if (input.title !== undefined && input.title.length > 200) {
    errors.push('title must be 200 characters or fewer')
  }
  if (input.link_url) {
    try {
      const url = new URL(input.link_url)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        errors.push('link_url must be an http(s) URL')
      }
    } catch {
      errors.push('link_url must be a valid URL')
    }
  }
  return errors
}

/** Validate an update patch; returns error strings (empty = valid). */
export function validateChannelPostPatch(patch: ChannelPostPatch): string[] {
  const errors: string[] = []
  if (patch.body_text !== undefined && !patch.body_text.trim()) {
    errors.push('body_text must not be empty')
  }
  if (patch.title !== undefined && patch.title !== null && patch.title.length > 200) {
    errors.push('title must be 200 characters or fewer')
  }
  if (patch.status !== undefined && !CHANNEL_POST_STATUSES.includes(patch.status)) {
    errors.push('status must be draft, copied, or posted')
  }
  if (patch.link_url) {
    try {
      const url = new URL(patch.link_url)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        errors.push('link_url must be an http(s) URL')
      }
    } catch {
      errors.push('link_url must be a valid URL')
    }
  }
  return errors
}

/**
 * The text the agent copies into the Channel composer: title, body,
 * then link, blank-line separated. Pure — no DB involved.
 */
export function composerText(post: Pick<ChannelPost, 'title' | 'body_text' | 'link_url'>): string {
  const parts = [
    post.title?.trim() || '',
    post.body_text.trim(),
    post.link_url?.trim() || '',
  ].filter(Boolean)
  return parts.join('\n\n')
}

/** List the account's channel posts, newest first. Missing table → []. */
export async function listChannelPosts(
  db: SupabaseClient,
  accountId: string,
): Promise<ChannelPost[]> {
  const { data, error } = await db
    .from('channel_posts')
    .select('*')
    .eq('account_id', accountId)
    .order('created_at', { ascending: false })

  if (error) {
    if (isMissingTableError(error)) return []
    throw error
  }
  return (data ?? []) as ChannelPost[]
}

/** Insert a draft post. Throws on validation or DB errors. */
export async function createChannelPost(
  db: SupabaseClient,
  accountId: string,
  input: ChannelPostInput,
): Promise<ChannelPost> {
  const errors = validateChannelPostInput(input)
  if (errors.length > 0) throw new Error(errors.join('; '))

  const { data, error } = await db
    .from('channel_posts')
    .insert({
      account_id: accountId,
      title: input.title?.trim() || null,
      body_text: input.body_text.trim(),
      link_url: input.link_url?.trim() || null,
      status: 'draft',
    })
    .select()
    .single()

  if (error) throw error
  return data as ChannelPost
}

/**
 * Update a post. Marking `posted` stamps `posted_at` (the agent did
 * it by hand on the Channel); moving back to `draft`/`copied`
 * clears the stamp.
 */
export async function updateChannelPost(
  db: SupabaseClient,
  accountId: string,
  id: string,
  patch: ChannelPostPatch,
): Promise<ChannelPost> {
  const errors = validateChannelPostPatch(patch)
  if (errors.length > 0) throw new Error(errors.join('; '))

  const update: Record<string, unknown> = {}
  if (patch.title !== undefined) update.title = patch.title?.trim() || null
  if (patch.body_text !== undefined) update.body_text = patch.body_text.trim()
  if (patch.link_url !== undefined) update.link_url = patch.link_url?.trim() || null
  if (patch.status !== undefined) {
    update.status = patch.status
    update.posted_at =
      patch.status === 'posted' ? new Date().toISOString() : null
  }

  const { data, error } = await db
    .from('channel_posts')
    .update(update)
    .eq('id', id)
    .eq('account_id', accountId)
    .select()
    .single()

  if (error) throw error
  return data as ChannelPost
}

/** Delete a post. */
export async function deleteChannelPost(
  db: SupabaseClient,
  accountId: string,
  id: string,
): Promise<void> {
  const { error } = await db
    .from('channel_posts')
    .delete()
    .eq('id', id)
    .eq('account_id', accountId)

  if (error) throw error
}
