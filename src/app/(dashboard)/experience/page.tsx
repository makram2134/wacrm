'use client'

// ============================================================
// /experience — Customer Experience hub (dashboard).
//
// Three sections:
//   (a) Urdu-script WhatsApp template drafts — create/edit
//       drafts here; submission to Meta happens by hand, and
//       the existing ah_vision_followup_reminder template is
//       never touched (the API rejects its name outright).
//   (b) Customer portal links — search a contact, mint a
//       public 30-day link to their own orders, copy + share.
//   (c) Shortcuts — tickets, voice ordering, orders.
// ============================================================

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Copy, Link2, Loader2, Mic, ShoppingBag, Ticket } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { createClient } from '@/lib/supabase/client'
import { contactSearchFilter } from '@/lib/contacts/search-filter'
import type {
  UrduTemplate,
  UrduTemplateCategory,
} from '@/lib/experience/urdu-templates'

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const el = document.createElement('textarea')
    el.value = text
    document.body.appendChild(el)
    el.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    document.body.removeChild(el)
    return ok
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong'
}

async function readError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string }
    return body.error ?? `Request failed (${res.status})`
  } catch {
    return `Request failed (${res.status})`
  }
}

interface ContactRow {
  id: string
  name: string | null
  phone: string
}

interface PortalLink {
  url: string
  expires_at: string
  contact: { id: string; name: string | null; phone: string }
}

export default function ExperiencePage() {
  const t = useTranslations('Experience.page')

  // --- (a) Urdu templates ------------------------------------------
  const [templates, setTemplates] = useState<UrduTemplate[]>([])
  const [templatesLoading, setTemplatesLoading] = useState(true)
  const [templatesError, setTemplatesError] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [formSaving, setFormSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [tplName, setTplName] = useState('')
  const [tplCategory, setTplCategory] =
    useState<UrduTemplateCategory>('utility')
  const [tplBody, setTplBody] = useState('')
  const [rowActionError, setRowActionError] = useState<string | null>(null)
  const [copiedLink, setCopiedLink] = useState<string | null>(null)

  const fetchTemplates = useCallback(async () => {
    setTemplatesLoading(true)
    setTemplatesError(null)
    try {
      const res = await fetch('/api/experience/urdu-templates')
      if (!res.ok) throw new Error(await readError(res))
      const body = (await res.json()) as { templates: UrduTemplate[] }
      setTemplates(body.templates ?? [])
    } catch (err) {
      setTemplatesError(errorMessage(err))
    } finally {
      setTemplatesLoading(false)
    }
  }, [])

  useEffect(() => {
    void fetchTemplates()
  }, [fetchTemplates])

  function resetForm() {
    setEditingId(null)
    setTplName('')
    setTplCategory('utility')
    setTplBody('')
    setFormError(null)
  }

  function startEdit(template: UrduTemplate) {
    setEditingId(template.id)
    setTplName(template.name)
    setTplCategory(template.category)
    setTplBody(template.body)
    setFormError(null)
  }

  async function saveTemplate() {
    setFormSaving(true)
    setFormError(null)
    try {
      const url = editingId
        ? `/api/experience/urdu-templates/${editingId}`
        : '/api/experience/urdu-templates'
      const res = await fetch(url, {
        method: editingId ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: tplName,
          body: tplBody,
          category: tplCategory,
        }),
      })
      if (!res.ok) throw new Error(await readError(res))
      resetForm()
      await fetchTemplates()
    } catch (err) {
      setFormError(errorMessage(err))
    } finally {
      setFormSaving(false)
    }
  }

  async function markSubmitted(id: string) {
    setRowActionError(null)
    try {
      const res = await fetch(`/api/experience/urdu-templates/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'submitted' }),
      })
      if (!res.ok) throw new Error(await readError(res))
      await fetchTemplates()
    } catch (err) {
      setRowActionError(errorMessage(err))
    }
  }

  async function deleteTemplate(template: UrduTemplate) {
    if (!window.confirm(t('urduTemplates.deleteConfirm'))) return
    setRowActionError(null)
    try {
      const res = await fetch(
        `/api/experience/urdu-templates/${template.id}`,
        { method: 'DELETE' },
      )
      if (!res.ok) throw new Error(await readError(res))
      if (editingId === template.id) resetForm()
      await fetchTemplates()
    } catch (err) {
      setRowActionError(errorMessage(err))
    }
  }

  // --- (b) Portal links --------------------------------------------
  const [search, setSearch] = useState('')
  const [searchResults, setSearchResults] = useState<ContactRow[]>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [searchDone, setSearchDone] = useState(false)
  const [generatingId, setGeneratingId] = useState<string | null>(null)
  const [portalLink, setPortalLink] = useState<PortalLink | null>(null)
  const [portalError, setPortalError] = useState<string | null>(null)

  async function searchContacts() {
    setSearching(true)
    setSearchError(null)
    setSearchDone(false)
    setPortalLink(null)
    try {
      const supabase = createClient()
      let query = supabase
        .from('contacts')
        .select('id, name, phone')
        .order('created_at', { ascending: false })
        .limit(10)
      const filter = contactSearchFilter(search)
      if (filter) query = query.or(filter)
      const { data, error } = await query
      if (error) throw new Error(error.message)
      setSearchResults((data ?? []) as ContactRow[])
      setSearchDone(true)
    } catch (err) {
      setSearchError(errorMessage(err))
    } finally {
      setSearching(false)
    }
  }

  async function generateLink(contact: ContactRow) {
    setGeneratingId(contact.id)
    setPortalError(null)
    setPortalLink(null)
    try {
      const res = await fetch('/api/experience/portal-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactId: contact.id }),
      })
      if (!res.ok) throw new Error(await readError(res))
      setPortalLink((await res.json()) as PortalLink)
    } catch (err) {
      setPortalError(errorMessage(err))
    } finally {
      setGeneratingId(null)
    }
  }

  return (
    <div className="flex flex-col gap-6 p-4 lg:p-6">
      <div>
        <h1 className="text-2xl font-semibold text-foreground">
          {t('title')}
        </h1>
        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
      </div>

      {/* (a) Urdu templates */}
      <Card>
        <CardHeader>
          <CardTitle>{t('urduTemplates.title')}</CardTitle>
          <CardDescription>{t('urduTemplates.description')}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-col gap-3">
            <div className="grid gap-3 md:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="tpl-name">{t('urduTemplates.nameLabel')}</Label>
                <Input
                  id="tpl-name"
                  value={tplName}
                  onChange={(e) => setTplName(e.target.value)}
                  placeholder={t('urduTemplates.namePlaceholder')}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="tpl-category">
                  {t('urduTemplates.categoryLabel')}
                </Label>
                <Select
                  value={tplCategory}
                  onValueChange={(v) =>
                    setTplCategory(v as UrduTemplateCategory)
                  }
                >
                  <SelectTrigger id="tpl-category">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(['utility', 'marketing', 'authentication'] as const).map(
                      (category) => (
                        <SelectItem key={category} value={category}>
                          {t(`urduTemplates.category.${category}`)}
                        </SelectItem>
                      ),
                    )}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="tpl-body">{t('urduTemplates.bodyLabel')}</Label>
              <Textarea
                id="tpl-body"
                value={tplBody}
                onChange={(e) => setTplBody(e.target.value)}
                placeholder={t('urduTemplates.bodyPlaceholder')}
                rows={4}
                dir="rtl"
              />
              <p className="text-xs text-muted-foreground">
                {t('urduTemplates.bodyHint')}
              </p>
            </div>
            <div className="flex gap-2">
              <Button
                onClick={saveTemplate}
                disabled={formSaving || !tplName.trim() || !tplBody.trim()}
              >
                {formSaving && (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                )}
                {editingId
                  ? t('urduTemplates.update')
                  : t('urduTemplates.create')}
              </Button>
              {editingId && (
                <Button variant="outline" onClick={resetForm}>
                  {t('common.cancel')}
                </Button>
              )}
            </div>
            {formError && (
              <p className="text-sm text-destructive">{formError}</p>
            )}
          </div>

          {templatesLoading && (
            <p className="text-sm text-muted-foreground">
              {t('common.loading')}
            </p>
          )}
          {templatesError && (
            <p className="text-sm text-destructive">{templatesError}</p>
          )}
          {rowActionError && (
            <p className="text-sm text-destructive">{rowActionError}</p>
          )}
          {!templatesLoading && !templatesError && templates.length === 0 && (
            <p className="text-sm text-muted-foreground">
              {t('urduTemplates.empty')}
            </p>
          )}
          {templates.length > 0 && (
            <ul className="flex flex-col gap-3">
              {templates.map((template) => (
                <li
                  key={template.id}
                  className="rounded-lg border border-border p-3"
                >
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      {template.name}
                    </span>
                    <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                      {t(`urduTemplates.status.${template.status}`)}
                    </span>
                  </div>
                  <p
                    className="text-sm whitespace-pre-wrap text-foreground"
                    dir="rtl"
                  >
                    {template.body}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t(`urduTemplates.category.${template.category}`)}
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {template.status === 'draft' && (
                      <>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => startEdit(template)}
                        >
                          {t('urduTemplates.edit')}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void markSubmitted(template.id)}
                        >
                          {t('urduTemplates.markSubmitted')}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => void deleteTemplate(template)}
                        >
                          {t('common.delete')}
                        </Button>
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {/* (b) Portal links */}
      <Card>
        <CardHeader>
          <CardTitle>{t('portal.title')}</CardTitle>
          <CardDescription>{t('portal.description')}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <Label htmlFor="portal-search">{t('portal.searchLabel')}</Label>
          <div className="flex gap-2">
            <Input
              id="portal-search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void searchContacts()
              }}
              placeholder={t('portal.searchPlaceholder')}
            />
            <Button onClick={searchContacts} disabled={searching}>
              {searching && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t('portal.search')}
            </Button>
          </div>
          {searchError && (
            <p className="text-sm text-destructive">{searchError}</p>
          )}
          {searchDone && searchResults.length === 0 && (
            <p className="text-sm text-muted-foreground">
              {t('portal.noResults')}
            </p>
          )}
          {searchResults.length > 0 && (
            <ul className="flex flex-col gap-2">
              {searchResults.map((contact) => (
                <li
                  key={contact.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border p-3"
                >
                  <span className="text-sm text-foreground">
                    {contact.name ?? contact.phone}
                    <span className="block text-xs text-muted-foreground">
                      {contact.phone}
                    </span>
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void generateLink(contact)}
                    disabled={generatingId === contact.id}
                  >
                    {generatingId === contact.id && (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    )}
                    <Link2 className="mr-1 h-3 w-3" />
                    {t('portal.generate')}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {portalError && (
            <p className="text-sm text-destructive">{portalError}</p>
          )}
          {portalLink && (
            <div className="rounded-lg border border-border bg-muted/50 p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-foreground">
                  {t('portal.linkLabel')}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={async () => {
                    if (await copyText(portalLink.url)) {
                      setCopiedLink(portalLink.url)
                      setTimeout(() => setCopiedLink(null), 2000)
                    }
                  }}
                >
                  <Copy className="mr-1 h-3 w-3" />
                  {copiedLink === portalLink.url
                    ? t('common.copied')
                    : t('common.copy')}
                </Button>
              </div>
              <p className="text-sm break-all text-foreground">
                {portalLink.url}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('portal.expiresAt', {
                  date: new Date(portalLink.expires_at).toLocaleDateString(),
                })}
              </p>
            </div>
          )}
        </CardContent>
      </Card>

      {/* (c) Shortcuts */}
      <Card>
        <CardHeader>
          <CardTitle>{t('quickLinks.title')}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          {(
            [
              { href: '/tickets', icon: Ticket, label: t('quickLinks.tickets') },
              { href: '/experience/voice', icon: Mic, label: t('quickLinks.voice') },
              { href: '/orders', icon: ShoppingBag, label: t('quickLinks.orders') },
            ] as const
          ).map(({ href, icon: Icon, label }) => (
            <Link
              key={href}
              href={href}
              className="inline-flex items-center gap-2 rounded-lg border border-border bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted"
            >
              <Icon className="h-4 w-4" />
              {label}
            </Link>
          ))}
        </CardContent>
      </Card>
    </div>
  )
}
