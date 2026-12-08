/**
 * Label persistence (Feature 6) — reuses the EXISTING `tags` +
 * `contact_tags` tables, exactly like auto-tagging
 * (src/lib/team/auto-tagging.ts).
 *
 * A label is a `tags` row whose name is the label key
 * (e.g. `tiktok_customer`); the display name / colour live in
 * src/lib/labels.ts. `syncContactLabels` brings a contact's labels
 * to the classified set: it ADDS missing label tags and REMOVES
 * label tags that no longer apply (e.g. `payment_pending` once the
 * order is paid). It only ever touches tags whose name is a
 * canonical label key — a human's own tags are never removed.
 *
 * All DB access goes through the tiny `LabelTagStore` port so this
 * module is unit-testable with an in-memory fake (store.test.ts).
 * The Supabase implementation is the only production one.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  LABEL_BY_KEY,
  isLabelKey,
  type LabelKey,
} from '@/lib/labels'
import { diffLabels } from './classify'

/** Minimal port — implemented by SupabaseLabelTagStore below. */
export interface LabelTagStore {
  /** Label keys currently attached to the contact. */
  listContactLabelKeys(contactId: string): Promise<LabelKey[]>
  /** Find-or-create the tag row for a label; returns its id. */
  ensureTag(accountId: string, key: LabelKey): Promise<string>
  /** Attach a tag id to a contact (no-op when already attached). */
  addContactTag(contactId: string, tagId: string): Promise<boolean>
  /** Detach a tag id from a contact. */
  removeContactTag(contactId: string, tagId: string): Promise<void>
  /** Tag id for a label key, or null when no such tag row exists. */
  findTagId(accountId: string, key: LabelKey): Promise<string | null>
}

export interface SyncLabelsResult {
  applied: LabelKey[]
  removed: LabelKey[]
  alreadyPresent: LabelKey[]
  failed: LabelKey[]
}

export async function syncContactLabels(
  store: LabelTagStore,
  input: { accountId: string; contactId: string; labels: LabelKey[] },
): Promise<SyncLabelsResult> {
  const result: SyncLabelsResult = {
    applied: [],
    removed: [],
    alreadyPresent: [],
    failed: [],
  }
  const current = await store.listContactLabelKeys(input.contactId)
  const { toAdd, toRemove } = diffLabels(current, input.labels)

  for (const key of toAdd) {
    try {
      const tagId = await store.ensureTag(input.accountId, key)
      const added = await store.addContactTag(input.contactId, tagId)
      if (added) result.applied.push(key)
      else result.alreadyPresent.push(key)
    } catch {
      result.failed.push(key)
    }
  }

  for (const key of toRemove) {
    try {
      const tagId = await store.findTagId(input.accountId, key)
      if (!tagId) continue
      await store.removeContactTag(input.contactId, tagId)
      result.removed.push(key)
    } catch {
      result.failed.push(key)
    }
  }

  return result
}

export class SupabaseLabelTagStore implements LabelTagStore {
  constructor(private readonly db: SupabaseClient) {}

  async listContactLabelKeys(contactId: string): Promise<LabelKey[]> {
    const { data, error } = await this.db
      .from('contact_tags')
      .select('tags(id, name)')
      .eq('contact_id', contactId)
    if (error || !data) return []
    const keys: LabelKey[] = []
    for (const row of data as { tags?: { name?: string } | null }[]) {
      const name = row.tags?.name
      if (isLabelKey(name)) keys.push(name)
    }
    return keys
  }

  async findTagId(accountId: string, key: LabelKey): Promise<string | null> {
    const { data, error } = await this.db
      .from('tags')
      .select('id')
      .eq('account_id', accountId)
      .eq('name', key)
      .maybeSingle()
    if (error || !data) return null
    return (data as { id: string }).id
  }

  async ensureTag(accountId: string, key: LabelKey): Promise<string> {
    const existing = await this.findTagId(accountId, key)
    if (existing) return existing
    const color = LABEL_BY_KEY[key].color
    const { data, error } = await this.db
      .from('tags')
      .insert({ account_id: accountId, name: key, color })
      .select('id')
      .maybeSingle()
    if (error || !data) {
      throw new Error(`Could not create tag for label ${key}`)
    }
    return (data as { id: string }).id
  }

  async addContactTag(contactId: string, tagId: string): Promise<boolean> {
    const { error } = await this.db
      .from('contact_tags')
      .insert({ contact_id: contactId, tag_id: tagId })
      .select('id')
      .maybeSingle()
    if (error?.code === '23505') return false
    if (error) throw new Error(`Could not attach tag: ${error.message}`)
    return true
  }

  async removeContactTag(contactId: string, tagId: string): Promise<void> {
    const { error } = await this.db
      .from('contact_tags')
      .delete()
      .eq('contact_id', contactId)
      .eq('tag_id', tagId)
    if (error) throw new Error(`Could not detach tag: ${error.message}`)
  }
}
